/**
 * Challonge Import Utility
 *
 * Pure parsing and standings logic for Challonge v1 API payloads.
 * No network access - the API calls live in app/api/challonge-import/route.ts.
 *
 * Play! Pokemon GO events are two-stage Challonge tournaments:
 * - Group stage (swiss): matches carry a `group_id`, and reference participants
 *   by their `group_player_ids`.
 * - Final stage (top cut): matches have `group_id: null`, and reference
 *   participants by their top-level `id`.
 *
 * Only top-cut players receive a `final_rank`, and ties are real (1,2,3,4,5,5,7,7).
 *
 * Finalizing a group stage reseeds the whole field, and from then on `seed` is
 * Challonge's own standing rather than registration order: the players going
 * through take seeds 1..n in group-finish order - at a 240-player event, the
 * eight group winners first, then the eight who came through their group's
 * losers bracket - and everyone else follows by how far they got. That is the
 * order the tournament page's standings panel lists, and the order the final
 * stage is drawn from, so it is what a day 2 graphic wants.
 */

// ============================================================================
// Types
// ============================================================================

export interface ChallongeParticipant {
  id: number;
  group_player_ids: number[];
  display_name: string;
  seed: number;
  final_rank: number | null;
}

export interface ChallongeMatch {
  id: number;
  state: string; // "complete" | "pending" | "open"
  group_id: number | null;
  round: number;
  player1_id: number | null;
  player2_id: number | null;
  winner_id: number | null;
  scores_csv: string;
  identifier: string;
  suggested_play_order: number | null;
}

export interface ChallongeTournament {
  name: string;
  /** "pending" | "group_stages_underway" | "group_stages_finalized" | "underway" | "awaiting_review" | "complete" */
  state: string;
  started_at: string | null;
  completed_at: string | null;
  group_stages_enabled: boolean;
}

/** The part of a tournament's own record the ordering depends on */
export type StandingsTournament = Pick<
  ChallongeTournament,
  "state" | "group_stages_enabled"
>;

/**
 * How a standings entry's position was determined.
 *
 * "final_rank" - Challonge's own placement. "pairing" - a match still to be
 * decided, so the entry sits next to its opponent. "bracket" - knocked out of a
 * bracket Challonge hasn't ranked yet, placed by how deep they got.
 * "group_stage" - placed by where the group stage left them, which is
 * Challonge's own order once it has reseeded the field. "swiss" - nothing but a
 * group-stage record to go on, which is approximate.
 */
export type StandingSource =
  | "final_rank"
  | "swiss"
  | "pairing"
  | "bracket"
  | "group_stage";

export interface StandingEntry {
  name: string;
  /** Challonge final_rank for top-cut players, otherwise null */
  rank: number | null;
  seed: number;
  source: StandingSource;
  matchWins: number;
  matchLosses: number;
  gameWins: number;
  gameLosses: number;
}

/**
 * "final" - Challonge has placed the field. "group_stage" - the group stage is
 * over and the final stage is not drawn yet, so the order is the standing the
 * group stage left. "pairings" - a bracket is being played right now.
 */
export type StandingsMode = "final" | "group_stage" | "pairings";

export interface StandingsResult {
  mode: StandingsMode;
  /**
   * How many players Challonge assigned a final_rank to (0 in pairings mode).
   * Events run as parallel group brackets rank their whole field, so this can
   * equal the participant count rather than a smaller top cut.
   */
  rankedCount: number;
  /** True when every participant carries a final_rank */
  fullFieldRanked: boolean;
  /**
   * How many players the group stage sends to the final stage, read off the
   * group deciders it leaves unplayed, or 0 when that can't be read - a group
   * stage still being played included. This is the top cut of a day 2 graphic
   * before any of day 2 has been played.
   */
  advancing: number;
  entries: StandingEntry[];
}

// ============================================================================
// URL Validation
// ============================================================================

/**
 * Validate a Challonge URL and derive the API tournament id.
 *
 * Subdomain-hosted tournaments are addressed as `{subdomain}-{slug}`:
 *   https://pokemongochampionshipseries.challonge.com/2027_GO_Brisbane
 *     -> pokemongochampionshipseries-2027_GO_Brisbane
 *
 * Top-level tournaments use the slug alone:
 *   https://challonge.com/abc123 -> abc123
 */
export function parseChallongeUrl(url: string): {
  valid: boolean;
  tournamentId?: string;
  error?: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { valid: false, error: "Invalid URL format" };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (hostname !== "challonge.com" && !hostname.endsWith(".challonge.com")) {
    return { valid: false, error: "URL must be from challonge.com" };
  }

  // First path segment is the tournament slug; ignore trailing pages
  // like /standings, /module, /log. The organizer's own view of a bracket
  // nests it under /tournaments/, so that prefix is dropped first:
  //   https://pokemongochampionshipseries.challonge.com/tournaments/18556217
  const segments = parsed.pathname.split("/").filter(Boolean);
  const path = segments[0] === "tournaments" ? segments.slice(1) : segments;
  const slug = path[0];
  if (!slug) {
    return { valid: false, error: "Missing tournament name in URL" };
  }

  // A numeric tournament id is global, so it is used on its own - prefixing
  // the organization subdomain would not resolve.
  if (/^\d+$/.test(slug)) {
    return { valid: true, tournamentId: slug };
  }

  const subdomain = hostname.endsWith(".challonge.com")
    ? hostname.slice(0, -".challonge.com".length)
    : "";

  // www is not an organization subdomain
  if (subdomain && subdomain !== "www") {
    return { valid: true, tournamentId: `${subdomain}-${slug}` };
  }

  return { valid: true, tournamentId: slug };
}

// ============================================================================
// Score Parsing
// ============================================================================

/**
 * Parse a Challonge `scores_csv` value into game counts.
 *
 * Ported from dracobot (commands/generate.js). Challonge encodes a DQ as a
 * negative score, which collides with the "-" separator and produces strings
 * like "0--1" (p1 0, p2 -1) or "-1--1". The original detects these by raw
 * string length, which is preserved here rather than re-derived.
 */
export function parseScoresCsv(scoresCsv: string): {
  p1Games: number;
  p2Games: number;
  dq: boolean;
} {
  let p1Games = 0;
  let p2Games = 0;
  let dq = false;

  for (const score of (scoresCsv || "").split(",")) {
    if (score.length === 5) {
      // "-1--1" - both sides negative
      dq = true;
      p1Games += Number(score.split("-")[1]) * -1;
      p2Games += Number(score.split("-")[3]) * -1;
      continue;
    }

    if (score.length === 4) {
      // "-1-0" or "0--1" - exactly one side negative
      dq = true;
      if (score.split("-")[0] === "") {
        p1Games += Number(score.split("-")[1]) * -1;
        p2Games += Number(score.split("-")[2]);
      } else {
        p1Games += Number(score.split("-")[0]);
        p2Games += Number(score.split("-")[2]) * -1;
      }
      continue;
    }

    p1Games += Number(score.split("-")[0]);
    p2Games += Number(score.split("-")[1]);
  }

  return {
    p1Games: Number.isNaN(p1Games) ? 0 : p1Games,
    p2Games: Number.isNaN(p2Games) ? 0 : p2Games,
    dq,
  };
}

// ============================================================================
// Standings
// ============================================================================

interface PlayerRecord {
  participant: ChallongeParticipant;
  matchWins: number;
  matchLosses: number;
  gameWins: number;
  gameLosses: number;
}

/**
 * Build a lookup from every id a match can reference to its participant.
 * Final-stage matches use `participant.id`; group-stage matches use the
 * ids in `participant.group_player_ids`.
 */
function buildRecordsById(
  participants: ChallongeParticipant[]
): Map<number, PlayerRecord> {
  const byId = new Map<number, PlayerRecord>();

  for (const participant of participants) {
    const record: PlayerRecord = {
      participant,
      matchWins: 0,
      matchLosses: 0,
      gameWins: 0,
      gameLosses: 0,
    };

    byId.set(participant.id, record);
    for (const groupPlayerId of participant.group_player_ids ?? []) {
      byId.set(groupPlayerId, record);
    }
  }

  return byId;
}

/**
 * Accumulate swiss (group stage) match and game records.
 * Mirrors dracobot's accounting in commands/generate.js.
 */
function accumulateGroupRecords(
  matches: ChallongeMatch[],
  byId: Map<number, PlayerRecord>
): void {
  for (const match of matches) {
    if (match.group_id === null) continue;
    if (match.state === "pending") continue;
    if (match.player1_id === null || match.player2_id === null) continue;

    const p1 = byId.get(match.player1_id);
    const p2 = byId.get(match.player2_id);
    if (!p1 || !p2) continue;

    const { p1Games, p2Games, dq } = parseScoresCsv(match.scores_csv);
    const totalGames = p1Games + p2Games;

    const p1Dq = dq && p1Games < p2Games;
    const p2Dq = dq && !p1Dq;

    if (p1Dq) {
      // A DQ costs the match but no game record is meaningful
      p2.matchWins++;
      p1.matchLosses++;
      continue;
    }

    if (p2Dq) {
      p1.matchWins++;
      p2.matchLosses++;
      continue;
    }

    // winner_id is in the same id space as player1_id/player2_id for this match
    if (match.winner_id === match.player1_id) {
      p1.matchWins++;
      p2.matchLosses++;
    } else {
      p2.matchWins++;
      p1.matchLosses++;
    }

    p1.gameWins += p1Games;
    p1.gameLosses += totalGames - p1Games;
    p2.gameWins += p2Games;
    p2.gameLosses += totalGames - p2Games;
  }
}

function toEntry(record: PlayerRecord, source: StandingSource): StandingEntry {
  return {
    name: record.participant.display_name,
    rank: record.participant.final_rank,
    seed: record.participant.seed,
    source,
    matchWins: record.matchWins,
    matchLosses: record.matchLosses,
    gameWins: record.gameWins,
    gameLosses: record.gameLosses,
  };
}

/**
 * How far along a final-stage match is, as a sort key that puts the players
 * closest to winning first.
 *
 * Challonge numbers winners-bracket rounds 1, 2, 3... and losers-bracket rounds
 * -1, -2, -3..., where -1 is the *first* losers round and the most negative is
 * the last. Everyone still in the winners bracket is guaranteed to place at or
 * above anyone in the losers bracket, so that side leads; within a side, the
 * deeper round comes first.
 */
function finalStageKey(match: ChallongeMatch): [number, number] {
  return match.round > 0 ? [0, -match.round] : [1, match.round];
}

/**
 * How far each player in the final stage got, as a sort key where a larger
 * number is a better placement.
 *
 * A run only ends in the losers bracket - a winners-bracket loss just drops a
 * player into it - so the losing round there is what says how deep they got,
 * and the deepest of them is used in case a bracket has been redrawn. Anyone
 * with no losers-bracket loss is still in, and leads them all.
 */
function finalStageDepths(finalStage: ChallongeMatch[]): Map<number, number> {
  const depths = new Map<number, number>();

  for (const match of finalStage) {
    for (const playerId of [match.player1_id, match.player2_id]) {
      if (playerId !== null && !depths.has(playerId)) {
        depths.set(playerId, Number.POSITIVE_INFINITY);
      }
    }
  }

  for (const match of finalStage) {
    if (match.round >= 0) continue; // A winners-bracket loss is not an exit
    if (match.state !== "complete" || match.winner_id === null) continue;
    if (match.player1_id === null || match.player2_id === null) continue;

    const loser =
      match.winner_id === match.player1_id ? match.player2_id : match.player1_id;
    const depth = -match.round;
    const current = depths.get(loser);
    if (current === undefined || current === Number.POSITIVE_INFINITY || depth > current) {
      depths.set(loser, depth);
    }
  }

  return depths;
}

/**
 * Order players by how they stand in a bracket Challonge hasn't ranked yet, so
 * consecutive pairs in the result are real pairings and land on one colored
 * pair line in the graphic.
 *
 * Events are run as parallel double-elimination group brackets (Frankfurt:
 * 4 groups of 28), with a final stage between the group survivors. Both the
 * group brackets and that final stage are read the same way:
 *
 * 1. Matches that are open (being played now), paired up.
 * 2. Matches still pending with at least one known player - someone waiting on
 *    a result, e.g. a group's losers-bracket finalist.
 * 3. In a final stage, everyone already knocked out of it, deepest exit first.
 *    A bracket part way through has only a match or two live, so without this
 *    most of the field would have nothing to order it but a day 1 record.
 * 4. Everyone else, so a larger graphic size still fills: by where the group
 *    stage left them once Challonge has reseeded the field, and by record - an
 *    approximation - when it hasn't.
 */
function buildPairingEntries(
  matches: ChallongeMatch[],
  records: PlayerRecord[],
  byId: Map<number, PlayerRecord>,
  reseeded: boolean
): StandingEntry[] {
  // A real final stage takes priority: it is the day 2 bracket
  const finalStage = matches.filter((m) => m.group_id === null);
  const hasFinalStage = finalStage.some(
    (m) => m.player1_id !== null || m.player2_id !== null
  );
  const stage = hasFinalStage ? finalStage : matches;

  // Only matches still to be decided are live pairings. On a freshly generated
  // bracket that is its whole opening round; part way through, it is whatever
  // is on stream now.
  const pairingMatches = stage.filter(
    (m) =>
      m.state !== "complete" &&
      (m.player1_id !== null || m.player2_id !== null)
  );

  // Matches in progress first, then those still waiting on a player
  const stateRank = (match: ChallongeMatch) => (match.state === "open" ? 0 : 1);

  pairingMatches.sort((a, b) => {
    if (hasFinalStage) {
      const [sideA, depthA] = finalStageKey(a);
      const [sideB, depthB] = finalStageKey(b);
      if (sideA !== sideB) return sideA - sideB;
      if (depthA !== depthB) return depthA - depthB;
    } else {
      if (stateRank(a) !== stateRank(b)) return stateRank(a) - stateRank(b);
      if ((a.group_id ?? 0) !== (b.group_id ?? 0)) {
        return (a.group_id ?? 0) - (b.group_id ?? 0);
      }
    }
    const orderA = a.suggested_play_order;
    const orderB = b.suggested_play_order;
    if (orderA !== null && orderB !== null && orderA !== orderB) {
      return orderA - orderB;
    }
    return a.identifier.localeCompare(b.identifier);
  });

  const entries: StandingEntry[] = [];
  const seen = new Set<number>();

  for (const match of pairingMatches) {
    for (const playerId of [match.player1_id, match.player2_id]) {
      if (playerId === null) continue;
      const record = byId.get(playerId);
      if (!record || seen.has(record.participant.id)) continue;
      seen.add(record.participant.id);
      entries.push(toEntry(record, "pairing"));
    }
  }

  // Then the rest of the bracket, in the order it knocked them out: the deeper
  // their exit, the better they placed. Part way through an event this is most
  // of the field, and a day 1 record says nothing about how day 2 has gone.
  if (hasFinalStage) {
    const byRecord = new Map<PlayerRecord, number>();
    for (const [playerId, depth] of finalStageDepths(finalStage)) {
      const record = byId.get(playerId);
      if (!record || seen.has(record.participant.id)) continue;
      // byId maps several ids to one record; keep the deepest run per player
      const current = byRecord.get(record);
      if (current === undefined || depth > current) byRecord.set(record, depth);
    }

    const placed = [...byRecord.entries()].sort(
      ([recordA, depthA], [recordB, depthB]) =>
        depthB - depthA || compareStanding(recordA, recordB, reseeded)
    );

    for (const [record] of placed) {
      if (seen.has(record.participant.id)) continue;
      seen.add(record.participant.id);
      entries.push(toEntry(record, "bracket"));
    }
  }

  // Fill the tail so a larger graphic size is still selectable
  for (const record of sortByStanding(records, reseeded)) {
    if (seen.has(record.participant.id)) continue;
    seen.add(record.participant.id);
    entries.push(toEntry(record, reseeded ? "group_stage" : "swiss"));
  }

  return entries;
}

/**
 * Whether `participant.seed` carries Challonge's own standing rather than the
 * order players registered in.
 *
 * The reseed happens when the group stage is finalized, so every state from
 * there on can be trusted: the final stage being drawn or played doesn't undo
 * it. Before it - a group stage still being played, or a single-stage bracket
 * that never has one - the seed is registration order and says nothing about
 * how anyone has done.
 */
function isReseeded(tournament?: StandingsTournament): boolean {
  if (!tournament?.group_stages_enabled) return false;
  return (
    tournament.state !== "pending" && tournament.state !== "group_stages_underway"
  );
}

/**
 * How many players the group stage sends through, read off the deciders it
 * leaves unplayed.
 *
 * Groups are run as double elimination but only their top two advance, so each
 * group's grand final is never played and its two players are the pair going
 * through. The result is checked against the reseed - the players it finds must
 * hold seeds 1..n, and there must be fewer of them than the field - so a group
 * stage run some other way, or one played out to a single winner per group,
 * answers 0 rather than something wrong.
 */
function countAdvancing(
  matches: ChallongeMatch[],
  byId: Map<number, PlayerRecord>,
  fieldSize: number
): number {
  const alive = new Set<PlayerRecord>();

  for (const match of matches) {
    if (match.group_id === null || match.state === "complete") continue;
    for (const playerId of [match.player1_id, match.player2_id]) {
      if (playerId === null) continue;
      const record = byId.get(playerId);
      if (record) alive.add(record);
    }
  }

  if (alive.size === 0 || alive.size >= fieldSize) return 0;

  const seeds = [...alive]
    .map((record) => record.participant.seed)
    .sort((a, b) => a - b);

  return seeds.every((seed, index) => seed === index + 1) ? seeds.length : 0;
}

/**
 * Compute an ordered standings list from Challonge participants and matches.
 *
 * "final" mode: top-cut players ordered by final_rank, then everyone else by
 * where the group stage left them. Challonge does not expose its official
 * swiss tiebreakers, so entries with source "swiss" - a field it has not
 * reseeded - are ordered by match record and game differential only and should
 * be treated as approximate.
 *
 * "group_stage" mode: the group stage is over and the final stage is not drawn
 * yet, so nothing is live and the order is Challonge's own reseed. The players
 * it advances come first, which is what a day 2 top cut graphic is.
 *
 * "pairings" mode: a bracket is being played, so it is ordered by matchup -
 * consecutive entries are the two sides of one match.
 *
 * `tournament` is optional only so the parsing can be exercised on its own;
 * without it the reseed can't be recognized and the order falls back to records.
 */
export function computeStandings(
  participants: ChallongeParticipant[],
  matches: ChallongeMatch[],
  tournament?: StandingsTournament
): StandingsResult {
  const byId = buildRecordsById(participants);
  accumulateGroupRecords(matches, byId);

  // One record per participant (byId holds duplicate keys per player)
  const records = participants
    .map((p) => byId.get(p.id))
    .filter((r): r is PlayerRecord => r !== undefined);

  // Only a reseeded field can be read for a cut: before that, the group
  // brackets have most of their matches still to play.
  const reseeded = isReseeded(tournament);
  const advancing = reseeded ? countAdvancing(matches, byId, records.length) : 0;
  const topCut = records.filter((r) => r.participant.final_rank !== null);

  if (topCut.length === 0) {
    // Between the two days: the group stage is finalized and the final stage
    // has no bracket yet, so the deciders left pending in the groups will never
    // be played and pairing their players up would invent matchups. Challonge's
    // reseed is the whole answer here - it leads with the players going through,
    // group winners before the players who came up through a losers bracket,
    // which is the order its standings panel shows and the order the top cut
    // graphic needs.
    const finalStageDrawn = matches.some(
      (m) => m.group_id === null && (m.player1_id !== null || m.player2_id !== null)
    );

    if (reseeded && !finalStageDrawn) {
      return {
        mode: "group_stage",
        rankedCount: 0,
        fullFieldRanked: false,
        advancing,
        entries: sortByStanding(records, true).map((r) => toEntry(r, "group_stage")),
      };
    }

    return {
      mode: "pairings",
      rankedCount: 0,
      fullFieldRanked: false,
      advancing,
      entries: buildPairingEntries(matches, records, byId, reseeded),
    };
  }

  const topCutIds = new Set(topCut.map((r) => r.participant.id));
  const rest = records.filter((r) => !topCutIds.has(r.participant.id));

  // Challonge hands out tied ranks freely (1,2,3,4,5,5,7,7,9,9,9,9,...).
  // Within a tie, order by the standing behind the rank: the group-stage seed
  // where the field has been reseeded, and the bracket record otherwise.
  const rankedEntries = topCut
    .slice()
    .sort((a, b) => {
      const rankDiff =
        (a.participant.final_rank ?? 0) - (b.participant.final_rank ?? 0);
      if (rankDiff !== 0) return rankDiff;
      return compareStanding(a, b, reseeded);
    })
    .map((r) => toEntry(r, "final_rank"));

  const restEntries = sortByStanding(rest, reseeded).map((r) =>
    toEntry(r, reseeded ? "group_stage" : "swiss")
  );

  return {
    mode: "final",
    rankedCount: topCut.length,
    fullFieldRanked: topCut.length === records.length,
    advancing,
    entries: [...rankedEntries, ...restEntries],
  };
}

/** Most match wins, then best game differential, then seed as a stable tiebreak */
function compareByRecord(a: PlayerRecord, b: PlayerRecord): number {
  if (b.matchWins !== a.matchWins) return b.matchWins - a.matchWins;
  const diffA = a.gameWins - a.gameLosses;
  const diffB = b.gameWins - b.gameLosses;
  if (diffB !== diffA) return diffB - diffA;
  return a.participant.seed - b.participant.seed;
}

/**
 * Order two players by the best standing available for them.
 *
 * A reseeded seed is Challonge's own standing, worked out with the tiebreakers
 * it doesn't publish, so it decides outright. Without one there is only the
 * record to re-derive, which is approximate.
 */
function compareStanding(
  a: PlayerRecord,
  b: PlayerRecord,
  reseeded: boolean
): number {
  if (reseeded) return a.participant.seed - b.participant.seed;
  return compareByRecord(a, b);
}

function sortByStanding(
  records: PlayerRecord[],
  reseeded: boolean
): PlayerRecord[] {
  return records.slice().sort((a, b) => compareStanding(a, b, reseeded));
}
