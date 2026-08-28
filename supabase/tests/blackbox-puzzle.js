// Shared BLACKBOX puzzle fixtures for the integration tests.
//
// A fully deterministic BLACKBOX puzzle (matches what the server generates,
// just pinned so assertions are readable):
//   letters: A->slot1, B->slot5, C->slot3
//   ghost:   A=7, B=1, C=4
//   offsets: +5, +8, +2 (cold = hot + offset, mod 10)
//   code:    slot1=7, slot2=7+5->2, slot3=4, slot4=4+8->2, slot5=1, slot6=1+2->3
//            => 7 2 4 2 1 3
//   grid:    B2(GHOST), C1(SWITCH), B1(CIPHER), A1(GHOST), A2(SWITCH), C2(CIPHER)

export const FIXED_PUZZLE = {
  code: '724213',
  hot: [1, 3, 5],
  cold: [2, 4, 6],
  offsets: [5, 8, 2],
  letters: { A: 1, B: 5, C: 3 },
  ghost: ['7', '1', '4'],
  grid: { nodes: ['B2', 'C1', 'B1', 'A1', 'A2', 'C2'], roles: ['GHOST', 'SWITCH', 'CIPHER', 'GHOST', 'SWITCH', 'CIPHER'] },
};

export const FIXED_PUZZLE_JSON = JSON.stringify(FIXED_PUZZLE);

// Which player (role-key) presses at each grid step, in order.
// host = CIPHER, mid = SWITCH, gho = GHOST (join order).
export const GRID_STEPS = ['gho', 'mid', 'host', 'gho', 'mid', 'host'];

export const GRID_NODE_BY_ROLE = {
  GHOST: ['B2', 'A1'],
  SWITCH: ['C1', 'A2'],
  CIPHER: ['B1', 'C2'],
};