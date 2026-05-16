// ---------------------------------------------------------------------------
// Helpers: đọc thông tin ending từ barlines
// ---------------------------------------------------------------------------

function parseEndingNumbers(value) {
  if (!value) return [];
  return value
    .split(",")
    .map((x) => Number(String(x).trim()))
    .filter(Boolean);
}

function getEndings(measure) {
  return measure.barlines
    .filter((b) => b.endingNumber)
    .map((b) => ({
      numbers: parseEndingNumbers(b.endingNumber),
      type: b.endingType || null,
      raw: b.endingNumber
    }));
}

function measureHasEndingForPass(measure, pass) {
  const endings = getEndings(measure);
  if (!endings.length) return false;
  return endings.some((e) => e.numbers.includes(pass));
}

function measureHasAnyEnding(measure) {
  return getEndings(measure).length > 0;
}

function shouldSkipEndingMeasure(measure, pass) {
  if (!measureHasAnyEnding(measure)) return false;
  return !measureHasEndingForPass(measure, pass);
}

// ---------------------------------------------------------------------------
// Helpers: tìm vị trí repeat
// ---------------------------------------------------------------------------

function findBackwardRepeat(measure) {
  return measure.barlines.find((b) => b.repeatBackward) || null;
}

function findForwardRepeatStart(score, endIndex) {
  const backward = findBackwardRepeat(score.measures[endIndex]);
  if (backward?.repeatStartMeasureIndex != null) return backward.repeatStartMeasureIndex;

  for (let i = endIndex; i >= 0; i -= 1) {
    if (score.measures[i].barlines.some((b) => b.repeatForward)) return i;
  }
  return 0;
}

function findEnding2After(score, backwardIndex) {
  for (let i = backwardIndex + 1; i < score.measures.length; i += 1) {
    const endings = getEndings(score.measures[i]);
    if (!endings.length) return null;
    if (endings.some((e) => e.numbers.includes(2))) return i;
    return null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Helpers: đọc marker D.C. / D.S. / Fine / Coda từ measure
//
// Quy ước trường trên measure object:
//   measure.daCapo   = true  → D.C. al Fine hoặc D.C. al Coda
//   measure.dalSegno = true  → D.S. al Fine hoặc D.S. al Coda
//   measure.alFine   = true  → kết hợp với daCapo/dalSegno → dừng tại Fine
//   measure.alCoda   = true  → kết hợp với daCapo/dalSegno → nhảy tới Coda
//   measure.fine     = true  → điểm dừng khi gặp trong dc_ds_pass
//   measure.segno    = true  → điểm bắt đầu cho D.S.
//   measure.coda     = true  → đầu đoạn Coda
//   measure.toCoda   = true  → điểm nhảy sang Coda (thường đi kèm alCoda)
// ---------------------------------------------------------------------------

function findFineIndex(measures) {
  return measures.findIndex((m) => m.fine);
}

function findSegnoIndex(measures) {
  return measures.findIndex((m) => m.segno);
}

function findCodaIndex(measures) {
  return measures.findIndex((m) => m.coda);
}

// ---------------------------------------------------------------------------
// buildRepeatBlocks: xây dựng danh sách các repeat block từ score
// ---------------------------------------------------------------------------

export function buildRepeatBlocks(score) {
  const blocks = [];
  for (let end = 0; end < score.measures.length; end += 1) {
    const backward = findBackwardRepeat(score.measures[end]);
    if (!backward) continue;

    const start        = findForwardRepeatStart(score, end);
    const ending1      = measureHasAnyEnding(score.measures[end]) ? [end] : [];
    const ending2Index = findEnding2After(score, end);
    const ending2      = ending2Index != null ? [ending2Index] : [];

    blocks.push({
      id: `${start}->${end}`,
      start,
      end,
      ending1,
      ending2,
      maxPasses: 2
    });
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// Lookup helpers
// ---------------------------------------------------------------------------

function blockForEnd(blocks, endIndex) {
  return blocks.find((b) => b.end === endIndex) || null;
}

function blockForEnding2(blocks, measureIndex) {
  return blocks.find((b) => b.ending2.includes(measureIndex)) || null;
}

// ---------------------------------------------------------------------------
// buildPlayOrder: xây dựng thứ tự chơi có xử lý repeat & ending
// ---------------------------------------------------------------------------

export function buildPlayOrder(score, maxIterations = 3000) {
  const blocks      = buildRepeatBlocks(score);
  const order       = [];
  const passByBlock = new Map(); // blockId → pass hiện tại (1-based)

  let i      = 0;
  let safety = 0;

  // ------------------------------------------------------------------
  // State machine cho D.C. / D.S. / Fine / Coda
  //   "normal"     → chơi bình thường, chưa có DC/DS jump
  //   "dc_ds_pass" → đang lần chơi lại sau khi nhảy DC/DS
  //   "coda"       → đã nhảy vào đoạn Coda
  // ------------------------------------------------------------------
  let jumpState  = "normal";
  let dcDsJumped = false; // chỉ thực hiện jump 1 lần duy nhất

  while (i >= 0 && i < score.measures.length && safety < maxIterations) {
    safety += 1;
    const measure = score.measures[i];

    // ------------------------------------------------------------------
    // Fine: khi đang dc_ds_pass và gặp measure.fine → kết thúc tại đây
    // ------------------------------------------------------------------
    if (jumpState === "dc_ds_pass" && measure.fine) {
      order.push({
        measureIndex  : i,
        measureNumber : measure.number,
        repeatPass    : 1,
        blockId       : null,
        skipped       : false,
        reason        : "fine-stop"
      });
      break;
    }

    // ------------------------------------------------------------------
    // toCoda / alCoda: khi đang dc_ds_pass → ghi nhận rồi nhảy tới Coda
    // ------------------------------------------------------------------
    if (jumpState === "dc_ds_pass" && (measure.toCoda || measure.alCoda)) {
      order.push({
        measureIndex  : i,
        measureNumber : measure.number,
        repeatPass    : 1,
        blockId       : null,
        skipped       : false,
        reason        : "to-coda"
      });
      const codaIdx = findCodaIndex(score.measures);
      if (codaIdx !== -1) {
        jumpState = "coda";
        i = codaIdx;
        continue;
      }
      i += 1;
      continue;
    }

    // ------------------------------------------------------------------
    // D.C. / D.S.: chỉ nhảy 1 lần (dcDsJumped bảo vệ khỏi infinite loop)
    // ------------------------------------------------------------------
    if (!dcDsJumped && (measure.daCapo || measure.dalSegno)) {
      order.push({
        measureIndex  : i,
        measureNumber : measure.number,
        repeatPass    : 1,
        blockId       : null,
        skipped       : false,
        reason        : measure.daCapo ? "da-capo" : "dal-segno"
      });

      dcDsJumped = true;
      jumpState  = "dc_ds_pass";

      if (measure.daCapo) {
        i = 0;
      } else {
        const segnoIdx = findSegnoIndex(score.measures);
        i = segnoIdx !== -1 ? segnoIdx : 0;
      }
      continue;
    }

    // ------------------------------------------------------------------
    // Case 1: Measure là ending 2 của một repeat block.
    // ------------------------------------------------------------------
    const ending2Block = blockForEnding2(blocks, i);
    if (ending2Block) {
      const blockPass  = passByBlock.get(ending2Block.id) || 1;
      const shouldPlay = blockPass >= ending2Block.maxPasses;
      const skipped    = !shouldPlay;

      order.push({
        measureIndex  : i,
        measureNumber : measure.number,
        repeatPass    : blockPass,
        blockId       : ending2Block.id,
        skipped,
        reason: skipped ? "skip ending2 on pass1" : "play ending2"
      });

      if (!skipped) {
        passByBlock.delete(ending2Block.id);
      }
      i += 1;
      continue;
    }

    // ------------------------------------------------------------------
    // Case 2: Measure là điểm kết thúc (backward repeat) của một block.
    // ------------------------------------------------------------------
    const blockEnd = blockForEnd(blocks, i);
    if (blockEnd) {
      const pass    = passByBlock.get(blockEnd.id) || 1;
      const skipped = shouldSkipEndingMeasure(measure, pass);

      order.push({
        measureIndex  : i,
        measureNumber : measure.number,
        repeatPass    : pass,
        blockId       : blockEnd.id,
        skipped,
        reason: skipped ? `skip ending for pass ${pass}` : `play repeat end pass ${pass}`
      });

      if (pass < blockEnd.maxPasses) {
        passByBlock.set(blockEnd.id, pass + 1);
        i = blockEnd.start;
        continue;
      }

      if (blockEnd.ending2.length) {
        i = blockEnd.ending2[0];
        continue;
      }

      passByBlock.delete(blockEnd.id);
      i += 1;
      continue;
    }

    // ------------------------------------------------------------------
    // Case 3: Measure thông thường.
    // ------------------------------------------------------------------
    let skip    = false;
    let blockId = null;
    let pass    = 1;

    for (const b of blocks) {
      const isInsideBlock = i >= b.start && i <= b.end;
      const isBlockActive = passByBlock.has(b.id);
      if (isInsideBlock && isBlockActive) {
        blockId = b.id;
        pass    = passByBlock.get(b.id);
        skip    = shouldSkipEndingMeasure(measure, pass);
        break;
      }
    }

    order.push({
      measureIndex  : i,
      measureNumber : measure.number,
      repeatPass    : pass,
      blockId,
      skipped: skip,
      reason : skip ? "skip" : "linear"
    });

    i += 1;
  }

  return order;
}
