const ROWS = 5;
const COLS = 6;
const GOLDS = 4;
const TILES = ROWS * COLS;

let exp = null;
let history = [];
let undoStack = [];
let valuesLoaded = false;
let latestSeq = 0;

function pushBuffer(buf, fn) {
  const len = buf.byteLength;
  const ptr = exp.gs_alloc(len);
  new Uint8Array(exp.memory.buffer).set(new Uint8Array(buf), ptr);
  const r = fn(ptr, len);
  exp.gs_free(ptr, len);
  return r;
}

async function loadWasm() {
  const resp = await fetch("gold_solver.wasm");
  if (!resp.ok) throw new Error(`HTTP ${resp.status} при загрузке gold_solver.wasm`);
  try {
    return (await WebAssembly.instantiateStreaming(resp.clone(), {})).instance;
  } catch {
    return (await WebAssembly.instantiate(await resp.arrayBuffer(), {})).instance;
  }
}

async function fetchBin(name) {
  const resp = await fetch(name);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} при загрузке ${name}`);
  return resp.arrayBuffer();
}

function replayMoves(moves) {
  exp.gs_reset();
  for (const m of moves) {
    if (exp.gs_apply(m.tile, m.outcome) <= 0) {
      return false;
    }
  }
  return true;
}

function buildTiles(solved) {
  const tiles = new Array(TILES);
  for (let t = 0; t < TILES; t++) {
    const obs = exp.gs_obs(t);
    const prob = obs >= 0 ? (obs >= 2 ? 1 : 0) : exp.gs_gold_prob(t);
    const sure = !solved && obs < 0 && exp.gs_certain_gold(t) === 1;
    const counts = solved || obs >= 0
      ? [0, 0, 0, 0]
      : [
          exp.gs_outcome_count(t, 0),
          exp.gs_outcome_count(t, 1),
          exp.gs_outcome_count(t, 2),
          exp.gs_outcome_count(t, 3),
        ];
    const tileValue = solved || obs >= 0 ? -1 : exp.gs_tile_value(t);
    tiles[t] = { obs, prob, sure, counts, tileValue };
  }
  return tiles;
}

function emitState(seq) {
  const pop = exp.gs_pop();
  const solved = pop <= 1;

  if (!solved && exp.gs_in_table() === 0) {
    postMessage({
      type: "solving",
      seq,
      pop,
      undoLen: undoStack.length,
      history: history.slice(),
      tiles: buildTiles(false),
    });
  }

  const best = solved ? -1 : exp.gs_solve();
  const bestMask = solved ? 0 : exp.gs_best_mask();
  const value = solved ? 0 : exp.gs_value();
  const fromTable = solved ? true : exp.gs_from_table() === 1;
  const exact = solved ? true : (typeof exp.gs_is_exact === "function" ? exp.gs_is_exact() === 1 : true);
  const solution = solved ? exp.gs_solution() : 0;

  postMessage({
    type: "state",
    seq,
    pop,
    undoLen: undoStack.length,
    best,
    bestMask,
    value,
    fromTable,
    exact,
    valuesLoaded,
    solution,
    history: history.slice(),
    tiles: buildTiles(solved),
  });
}

async function init(initialMoves, seq) {
  let instance;
  try {
    instance = await loadWasm();
  } catch (e) {
    postMessage({ type: "fatal", title: "Не загрузилось ядро солвера", detail: String(e) });
    return;
  }
  exp = instance.exports;

  if (!exp.gs_init(ROWS, COLS, GOLDS, 1, 20)) {
    postMessage({
      type: "fatal",
      title: "Ядро не собрало модель",
      detail: "Проверьте параметры доски.",
    });
    return;
  }

  postMessage({ type: "status", text: "Загрузка…" });
  try {
    const mv = await fetchBin("dp5x6-moves.bin");
    if (!pushBuffer(mv, (p, l) => exp.gs_load_moves(p, l))) {
      postMessage({
        type: "fatal",
        title: "Таблица не подошла к модели",
        detail: "Файл собран для другой доски.",
      });
      return;
    }
  } catch (e) {
    postMessage({ type: "fatal", title: "Не загрузилась таблица ходов", detail: String(e) });
    return;
  }

  history = [];
  undoStack = [];
  if (Array.isArray(initialMoves)) {
    for (const m of initialMoves) {
      if (exp.gs_apply(m.tile, m.outcome) > 0) {
        undoStack.push(history.slice());
        history.push({ tile: m.tile, outcome: m.outcome });
      }
    }
  }

  emitState(seq);

  try {
    const vb = await fetchBin("dp5x6-values.bin");
    if (pushBuffer(vb, (p, l) => exp.gs_load_values(p, l)) === 1) {
      valuesLoaded = true;
      emitState(latestSeq);
    }
  } catch {

  }
}

onmessage = (ev) => {
  const msg = ev.data;
  if (!msg) return;
  if (msg.type !== "inspect_opened" && typeof msg.seq === "number") latestSeq = msg.seq;

  if (msg.type === "init") {
    init(msg.moves, msg.seq);
    return;
  }
  if (!exp) return;

  if (msg.type === "apply") {
    if (exp.gs_apply(msg.tile, msg.outcome) > 0) {
      undoStack.push(history.slice());
      history.push({ tile: msg.tile, outcome: msg.outcome });
      emitState(msg.seq);
    }
  } else if (msg.type === "inspect_opened") {
    const without = history.filter((m) => m.tile !== msg.tile);
    let counts = [0, 0, 0, 0];
    let basePop = 0;
    if (replayMoves(without)) {
      basePop = exp.gs_pop();
      counts = [
        exp.gs_outcome_count(msg.tile, 0),
        exp.gs_outcome_count(msg.tile, 1),
        exp.gs_outcome_count(msg.tile, 2),
        exp.gs_outcome_count(msg.tile, 3),
      ];
    }
    replayMoves(history);
    postMessage({
      type: "opened_options",
      seq: msg.seq,
      tile: msg.tile,
      counts,
      basePop,
    });
  } else if (msg.type === "edit") {
    const next = history.map((m) =>
      m.tile === msg.tile ? { tile: m.tile, outcome: msg.outcome } : m
    );
    if (replayMoves(next)) {
      undoStack.push(history.slice());
      history = next;
      emitState(msg.seq);
    } else {
      replayMoves(history);
    }
  } else if (msg.type === "clear") {
    const next = history.filter((m) => m.tile !== msg.tile);
    if (next.length !== history.length && replayMoves(next)) {
      undoStack.push(history.slice());
      history = next;
      emitState(msg.seq);
    } else {
      replayMoves(history);
    }
  } else if (msg.type === "undo") {
    if (undoStack.length > 0) {
      const prev = undoStack.pop();
      if (replayMoves(prev)) {
        history = prev;
        emitState(msg.seq);
      }
    }
  } else if (msg.type === "reset") {
    exp.gs_reset();
    history = [];
    undoStack = [];
    emitState(msg.seq);
  }
};
