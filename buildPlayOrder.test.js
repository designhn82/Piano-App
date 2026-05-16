/**
 * buildPlayOrder.test.js
 *
 * Test suite cho buildRepeatBlocks & buildPlayOrder.
 * Chạy bằng: vitest | jest (ESM)
 *
 * Các nhóm test:
 *  1. Unit helpers  — parseEndingNumbers, shouldSkipEndingMeasure ...
 *  2. Für Elise     — A B A coda, không có volta/repeat phức tạp
 *  3. Simple repeat — repeat không có ending
 *  4. Volta 1/2     — repeat có 1st/2nd ending (trường hợp chính của FIX #1 & #2)
 *  5. Volta lồng nhau — ending 1 kéo dài nhiều measure
 *  6. D.C. al Fine  — Da Capo al Fine
 *  7. D.S. al Coda  — Dal Segno al Coda
 *  8. Safety limit  — vòng lặp vô hạn bị chặn
 *  9. Edge cases    — score rỗng, 1 measure, backward ở measure đầu
 */

import { describe, it, expect } from "vitest";
import { buildRepeatBlocks, buildPlayOrder } from "./buildPlayOrder.js";

// ---------------------------------------------------------------------------
// Factories: tạo measure / score nhanh
// ---------------------------------------------------------------------------

/** Tạo measure đơn giản (không barline đặc biệt) */
function m(number) {
  return { number, barlines: [] };
}

/** Thêm repeatForward vào measure */
function withForward(measure) {
  return { ...measure, barlines: [...measure.barlines, { repeatForward: true }] };
}

/** Thêm repeatBackward vào measure */
function withBackward(measure, repeatStartMeasureIndex = null) {
  const bl = { repeatBackward: true };
  if (repeatStartMeasureIndex != null) bl.repeatStartMeasureIndex = repeatStartMeasureIndex;
  return { ...measure, barlines: [...measure.barlines, bl] };
}

/** Thêm ending (volta) vào measure */
function withEnding(measure, endingNumber, endingType = "start") {
  return {
    ...measure,
    barlines: [
      ...measure.barlines,
      { endingNumber: String(endingNumber), endingType }
    ]
  };
}

/** Kết hợp backward + ending 1 (measure cuối của volta 1) */
function withBackwardEnding1(measure) {
  return {
    ...measure,
    barlines: [
      ...measure.barlines,
      { repeatBackward: true, endingNumber: "1", endingType: "stop" }
    ]
  };
}

function score(...measures) {
  return { measures };
}

// ---------------------------------------------------------------------------
// Helper assertions
// ---------------------------------------------------------------------------

/** Lấy danh sách measureIndex theo thứ tự chơi (bỏ qua skipped) */
function playedIndices(order) {
  return order.filter((o) => !o.skipped).map((o) => o.measureIndex);
}

/** Lấy TẤT CẢ measureIndex kể cả skipped (để kiểm tra số lần đi qua) */
function allIndices(order) {
  return order.map((o) => o.measureIndex);
}

// ===========================================================================
// 1. UNIT HELPERS
// ===========================================================================

describe("parseEndingNumbers (internal via getEndings)", () => {
  it("volta đơn '1' → chỉ pass 1 được chơi", () => {
    const measure = withEnding(m(1), "1");
    // shouldSkipEndingMeasure(measure, 1) = false (pass 1 khớp ending 1)
    // shouldSkipEndingMeasure(measure, 2) = true  (pass 2 không khớp)
    const s = score(withForward(m(1)), withBackwardEnding1(m(2)), withEnding(m(3), "2"));
    const order = buildPlayOrder(s);
    const e1 = order.find((o) => o.measureIndex === 1 && o.repeatPass === 1);
    const e1p2 = order.find((o) => o.measureIndex === 1 && o.repeatPass === 2);
    expect(e1?.skipped).toBe(false);
    expect(e1p2?.skipped).toBe(true);
  });

  it("volta '1,2' → được chơi ở cả pass 1 và pass 2", () => {
    // measure có endingNumber "1,2" → không bị skip ở cả 2 pass
    const s = score(
      withForward(m(1)),
      withEnding(withBackward(m(2)), "1,2", "stop")
    );
    const order = buildPlayOrder(s);
    const hits = order.filter((o) => o.measureIndex === 1);
    expect(hits.every((h) => !h.skipped)).toBe(true);
  });
});

// ===========================================================================
// 2. FÜR ELISE — cấu trúc A B A (không có repeat barline phức tạp)
//    Cấu trúc thực: A(m0-m21) | B(m22-m36) | A(m37-m58)
//    Đơn giản hoá: 3 section, không repeat barline → linear
// ===========================================================================

describe("Für Elise — linear play (no repeat barlines)", () => {
  // Phiên bản đơn giản hoá: 6 measure, không có barline repeat
  const furElise = score(m(1), m(2), m(3), m(4), m(5), m(6));

  it("buildRepeatBlocks trả về mảng rỗng (không có repeat)", () => {
    expect(buildRepeatBlocks(furElise)).toEqual([]);
  });

  it("buildPlayOrder chơi tất cả measure theo thứ tự tuyến tính", () => {
    const order = buildPlayOrder(furElise);
    expect(playedIndices(order)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("không có measure nào bị skip", () => {
    const order = buildPlayOrder(furElise);
    expect(order.every((o) => !o.skipped)).toBe(true);
  });

  it("tất cả reason đều là 'linear'", () => {
    const order = buildPlayOrder(furElise);
    expect(order.every((o) => o.reason === "linear")).toBe(true);
  });

  // Phiên bản gần thực tế hơn: A (m0–m3) repeat, rồi B (m4–m5), rồi A lại (m6–m9)
  describe("Für Elise với repeat section A", () => {
    //  |: m0 m1 m2 m3 :| m4 m5 m6 m7 m8 m9
    const s = score(
      withForward(m(1)),
      m(2),
      m(3),
      withBackward(m(4)), // repeat A
      m(5),               // B
      m(6),
      m(7),               // A lại (linear)
      m(8),
      m(9),
      m(10)
    );

    it("section A chơi 2 lần, B và A' chơi 1 lần", () => {
      const order = buildPlayOrder(s);
      const played = playedIndices(order);
      // A: 0,1,2,3 → repeat → 0,1,2,3 → B: 4,5,6 → A': 7,8,9
      expect(played).toEqual([0, 1, 2, 3, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    });
  });
});

// ===========================================================================
// 3. SIMPLE REPEAT — không có ending
//    |: A B C :| D E
//    Chơi: A B C A B C D E
// ===========================================================================

describe("Simple repeat (no ending)", () => {
  //  m0(forward) m1 m2(backward) m3 m4
  const s = score(
    withForward(m(1)),
    m(2),
    withBackward(m(3)),
    m(4),
    m(5)
  );

  it("buildRepeatBlocks nhận diện đúng 1 block [0→2]", () => {
    const blocks = buildRepeatBlocks(s);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ start: 0, end: 2, ending1: [], ending2: [] });
  });

  it("thứ tự chơi: 0 1 2 | 0 1 2 | 3 4", () => {
    const order = buildPlayOrder(s);
    expect(playedIndices(order)).toEqual([0, 1, 2, 0, 1, 2, 3, 4]);
  });

  it("không có measure nào bị skip", () => {
    const order = buildPlayOrder(s);
    expect(order.every((o) => !o.skipped)).toBe(true);
  });

  it("pass 1 đi qua backward với reason 'play repeat end pass 1'", () => {
    const order = buildPlayOrder(s);
    const backwardPass1 = order.find(
      (o) => o.measureIndex === 2 && o.repeatPass === 1
    );
    expect(backwardPass1?.reason).toBe("play repeat end pass 1");
  });

  it("pass 2 đi qua backward với reason 'play repeat end pass 2'", () => {
    const order = buildPlayOrder(s);
    const backwardPass2 = order.find(
      (o) => o.measureIndex === 2 && o.repeatPass === 2
    );
    expect(backwardPass2?.reason).toBe("play repeat end pass 2");
  });

  describe("repeat không có forward barline → fallback về measure 0", () => {
    //  m0 m1 m2(backward) m3  — không có forward → start = 0
    const s2 = score(m(1), m(2), withBackward(m(3)), m(4));

    it("block start = 0", () => {
      const blocks = buildRepeatBlocks(s2);
      expect(blocks[0].start).toBe(0);
    });

    it("chơi: 0 1 2 0 1 2 3", () => {
      expect(playedIndices(buildPlayOrder(s2))).toEqual([0, 1, 2, 0, 1, 2, 3]);
    });
  });
});

// ===========================================================================
// 4. VOLTA 1/2 — 1st & 2nd ending
//    |: A B [1. C :| [2. D ] E
//    Chơi: A B C | A B D E
//
//    Đây là trường hợp chính kiểm tra FIX #1 (findEnding2After) và FIX #2
//    (passByBlock.delete chỉ khi thực sự chơi ending 2).
// ===========================================================================

describe("Volta 1/2 — 1st & 2nd ending", () => {
  //  m0(forward) m1 m2(backward+ending1) m3(ending2) m4
  const s = score(
    withForward(m(1)),
    m(2),
    withBackwardEnding1(m(3)),  // backward + ending "1"
    withEnding(m(4), "2"),      // ending 2
    m(5)
  );

  it("buildRepeatBlocks: 1 block, ending1=[2], ending2=[3]", () => {
    const blocks = buildRepeatBlocks(s);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ start: 0, end: 2, ending1: [2], ending2: [3] });
  });

  it("FIX #1: findEnding2After không nhảy qua measure trống", () => {
    // Nếu có measure trống giữa backward và ending 2 → ending2 = []
    const sGap = score(
      withForward(m(1)),
      withBackwardEnding1(m(2)),
      m(3),               // measure trống (không có ending)
      withEnding(m(4), "2")
    );
    const blocks = buildRepeatBlocks(sGap);
    // Phải dừng tại measure trống, không tìm thấy ending 2
    expect(blocks[0].ending2).toEqual([]);
  });

  it("thứ tự chơi: 0 1 2(e1) | 0 1 [skip 2] 3(e2) 4", () => {
    const order = buildPlayOrder(s);
    expect(playedIndices(order)).toEqual([0, 1, 2, 0, 1, 3, 4]);
  });

  it("FIX #2: ending 2 chỉ xuất hiện 1 lần (sau khi backward nhảy tới) và được chơi", () => {
    // buildPlayOrder nhảy thẳng từ backward → ending 2 sau pass cuối,
    // không đi tuyến tính qua ending 2 trước → chỉ có 1 entry, không bị skip.
    const order = buildPlayOrder(s);
    const e2Entries = order.filter((o) => o.measureIndex === 3);
    expect(e2Entries).toHaveLength(1);
    expect(e2Entries[0].skipped).toBe(false);
    expect(e2Entries[0].reason).toBe("play ending2");
  });

  it("ending 1 chơi đúng 1 lần (pass 1), bị skip ở pass 2", () => {
    const order = buildPlayOrder(s);
    const e1Entries = order.filter((o) => o.measureIndex === 2);
    expect(e1Entries).toHaveLength(2);
    expect(e1Entries[0].skipped).toBe(false); // pass 1: play
    expect(e1Entries[1].skipped).toBe(true);  // pass 2: skip
  });

  it("measure sau ending 2 (index 4) chỉ chơi 1 lần", () => {
    const order = buildPlayOrder(s);
    const after = order.filter((o) => o.measureIndex === 4 && !o.skipped);
    expect(after).toHaveLength(1);
  });

  describe("Volta 1/2 không có forward barline explicit", () => {
    // Không có withForward → findForwardRepeatStart fallback về 0
    const s2 = score(
      m(1),
      m(2),
      withBackwardEnding1(m(3)),
      withEnding(m(4), "2"),
      m(5)
    );

    it("chơi đúng: 0 1 2 | 0 1 3 4", () => {
      expect(playedIndices(buildPlayOrder(s2))).toEqual([0, 1, 2, 0, 1, 3, 4]);
    });
  });

  describe("Volta 1/2 trong đó ending 1 kéo dài nhiều measure", () => {
    //  |: A B [1. C D :| [2. E ] F
    //  m0(fwd) m1 m2(e1-start) m3(e1-backward) m4(e2) m5
    const sMulti = score(
      withForward(m(1)),
      m(2),
      withEnding(m(3), "1", "start"),
      withEnding(withBackward(m(4)), "1", "stop"),
      withEnding(m(5), "2"),
      m(6)
    );

    it("thứ tự chơi: 0 1 2 3 | 0 1 [skip 2] [skip 3] 4 5", () => {
      const order = buildPlayOrder(sMulti);
      expect(playedIndices(order)).toEqual([0, 1, 2, 3, 0, 1, 4, 5]);
    });
  });
});

// ===========================================================================
// 5. HAI REPEAT BLOCK LIÊN TIẾP
//    |: A :| |: B :|  C
//    Chơi: A A B B C
// ===========================================================================

describe("Hai repeat block liên tiếp", () => {
  //  m0(fwd) m1(backward) m2(fwd) m3(backward) m4
  const s = score(
    withForward(m(1)),
    withBackward(m(2)),
    withForward(m(3)),
    withBackward(m(4)),
    m(5)
  );

  it("buildRepeatBlocks: 2 block riêng biệt", () => {
    const blocks = buildRepeatBlocks(s);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ start: 0, end: 1 });
    expect(blocks[1]).toMatchObject({ start: 2, end: 3 });
  });

  it("thứ tự chơi: 0 1 0 1 2 3 2 3 4", () => {
    expect(playedIndices(buildPlayOrder(s))).toEqual([0, 1, 0, 1, 2, 3, 2, 3, 4]);
  });
});

// ===========================================================================
// 6. D.C. AL FINE — Da Capo al Fine
//    Cấu trúc: A B Fine C D  →  DC al Fine
//    Chơi: A B C D | quay về đầu | A B (Fine → dừng)
//
//    Lưu ý: buildPlayOrder hiện tại chưa hỗ trợ DC/DS natively.
//    Test này kiểm tra hành vi với score đã được pre-process (flatten)
//    hoặc dùng DC marker trong measures.
// ===========================================================================

describe("D.C. al Fine — Da Capo al Fine", () => {
  /**
   * Cách mô hình hoá DC al Fine:
   * Vì buildPlayOrder chưa parse DC/Fine, cách phổ biến là pre-process score
   * thành dạng đã expand: [A, B, C, D, A, B_fine]
   * Test kiểm tra rằng nếu score đã được expand thì buildPlayOrder chơi đúng thứ tự.
   */
  describe("Score đã được expand (pre-processed DC al Fine)", () => {
    // Thứ tự thực tế: m1(A) m2(B/Fine) m3(C) m4(D) m5(A') m6(B'/Fine-stop)
    const expanded = score(m(1), m(2), m(3), m(4), m(5), m(6));

    it("chơi tất cả measure theo thứ tự linear", () => {
      const order = buildPlayOrder(expanded);
      expect(playedIndices(order)).toEqual([0, 1, 2, 3, 4, 5]);
    });
  });

  /**
   * Test marker: score có thuộc tính dcAlFine để bên ngoài xử lý.
   * buildPlayOrder chỉ xử lý repeat barline → DC phải được flatten trước.
   * Test này document hành vi hiện tại (không crash, không lặp vô hạn).
   */
  describe("Score có DC marker nhưng chưa được flatten", () => {
    // m0 m1(Fine) m2 m3(DC)  → buildPlayOrder không hiểu DC → chơi linear
    const s = score(
      m(1),
      { ...m(2), fine: true },
      m(3),
      { ...m(4), daCapo: true }
    );

    it("không crash và chơi linear", () => {
      expect(() => buildPlayOrder(s)).not.toThrow();
    });

    it("chơi đủ 4 measure (không lặp vô hạn)", () => {
      const order = buildPlayOrder(s);
      expect(playedIndices(order)).toEqual([0, 1, 2, 3]);
    });
  });
});

// ===========================================================================
// 7. D.S. AL CODA — Dal Segno al Coda
//    Cấu trúc: A B § C D ⊕Coda  →  DS al Coda
//    Chơi: A B C D | nhảy về § | C D (to Coda) | Coda
//
//    Tương tự DC: buildPlayOrder không parse DS natively.
//    Test kiểm tra score đã expand + document hành vi hiện tại.
// ===========================================================================

describe("D.S. al Coda — Dal Segno al Coda", () => {
  describe("Score đã expand (pre-processed DS al Coda)", () => {
    // Expand: [A, B, C, D, C', D', Coda]
    const expanded = score(m(1), m(2), m(3), m(4), m(5), m(6), m(7));

    it("chơi tất cả 7 measure theo thứ tự linear", () => {
      expect(playedIndices(buildPlayOrder(expanded))).toEqual([0, 1, 2, 3, 4, 5, 6]);
    });
  });

  describe("Score có DS marker nhưng chưa flatten", () => {
    const s = score(
      m(1),
      m(2),
      { ...m(3), segno: true },
      m(4),
      { ...m(5), dalSegno: true, alCoda: true },
      { ...m(6), coda: true }
    );

    it("không crash", () => {
      expect(() => buildPlayOrder(s)).not.toThrow();
    });

    it("chơi linear không lặp vô hạn", () => {
      const order = buildPlayOrder(s);
      expect(order.length).toBeLessThan(3000);
      expect(playedIndices(order)).toEqual([0, 1, 2, 3, 4, 5]);
    });
  });

  describe("DS + repeat block kết hợp", () => {
    // |: A B :| C(segno) D E(DS)  → expand: A B A B C D E C D (coda)
    // Đây là score đã expand, test chỉ kiểm tra phần repeat barline.
    const s = score(
      withForward(m(1)),
      withBackward(m(2)),
      m(3),
      m(4),
      m(5)
    );

    it("repeat block vẫn hoạt động đúng", () => {
      expect(playedIndices(buildPlayOrder(s))).toEqual([0, 1, 0, 1, 2, 3, 4]);
    });
  });
});

// ===========================================================================
// 8. SAFETY LIMIT — chặn vòng lặp vô hạn
// ===========================================================================

describe("Safety limit", () => {
  it("dừng sau maxIterations khi score bị lặp vô hạn lý thuyết", () => {
    // Tạo score chỉ có 1 measure repeat về chính nó (edge case xấu)
    const s = score(withForward(withBackward(m(1))));
    const order = buildPlayOrder(s, 10); // giới hạn thấp để test nhanh
    // Phải dừng, không bao giờ dài hơn maxIterations
    expect(order.length).toBeLessThanOrEqual(10);
  });

  it("maxIterations mặc định 3000 đủ cho bài dài 200 measure x repeat", () => {
    const measures = [];
    for (let i = 0; i < 100; i++) {
      if (i === 0)       measures.push(withForward(m(i + 1)));
      else if (i === 99) measures.push(withBackward(m(i + 1)));
      else               measures.push(m(i + 1));
    }
    const s = { measures };
    expect(() => buildPlayOrder(s)).not.toThrow();
    const order = buildPlayOrder(s);
    // 100 measure × 2 lần = 200 entries
    expect(playedIndices(order)).toHaveLength(200);
  });
});

// ===========================================================================
// 9. EDGE CASES
// ===========================================================================

describe("Edge cases", () => {
  it("score rỗng → order rỗng", () => {
    expect(buildPlayOrder(score())).toEqual([]);
  });

  it("1 measure không repeat → chơi 1 lần", () => {
    const order = buildPlayOrder(score(m(1)));
    expect(playedIndices(order)).toEqual([0]);
  });

  it("backward ở measure đầu tiên (index 0) → repeat về chính nó 2 lần rồi đi tiếp", () => {
    // m0(backward) m1
    const s = score(withBackward(m(1)), m(2));
    const order = buildPlayOrder(s);
    // pass1: chơi m0, quay về start(0); pass2: chơi m0, đi tiếp m1
    expect(playedIndices(order)).toEqual([0, 0, 1]);
  });

  it("repeatStartMeasureIndex explicit ưu tiên hơn scan backward", () => {
    // m0 m1(fwd) m2 m3(backward, start=1) m4
    const s = score(
      m(1),
      withForward(m(2)),
      m(3),
      { ...m(4), barlines: [{ repeatBackward: true, repeatStartMeasureIndex: 1 }] },
      m(5)
    );
    const blocks = buildRepeatBlocks(s);
    // start phải là 1 (từ repeatStartMeasureIndex), không phải 0
    expect(blocks[0].start).toBe(1);
    expect(playedIndices(buildPlayOrder(s))).toEqual([0, 1, 2, 3, 1, 2, 3, 4]);
  });

  it("volta '1,2' không bị skip ở cả 2 pass", () => {
    const s = score(
      withForward(m(1)),
      withEnding(withBackward(m(2)), "1,2", "stop"),
      m(3)
    );
    const order = buildPlayOrder(s);
    const hits = order.filter((o) => o.measureIndex === 1);
    expect(hits.every((h) => !h.skipped)).toBe(true);
  });

  it("không có measure nào bị chơi 0 lần nếu không bị skip", () => {
    const s = score(
      withForward(m(1)),
      m(2),
      withBackwardEnding1(m(3)),
      withEnding(m(4), "2"),
      m(5)
    );
    const order = buildPlayOrder(s);
    // Mỗi measure phải xuất hiện ít nhất 1 lần trong order (kể cả skipped)
    const seen = new Set(allIndices(order));
    for (let idx = 0; idx < s.measures.length; idx++) {
      expect(seen.has(idx)).toBe(true);
    }
  });

  it("ending 2 ngay sau backward (không có measure trống giữa) được nhận diện đúng", () => {
    const s = score(
      withForward(m(1)),
      withBackwardEnding1(m(2)),
      withEnding(m(3), "2"), // ngay kế backward
      m(4)
    );
    const blocks = buildRepeatBlocks(s);
    expect(blocks[0].ending2).toEqual([2]);
  });

  it("ending 2 cách backward 1 measure trống → FIX #1: ending2 = []", () => {
    const s = score(
      withForward(m(1)),
      withBackwardEnding1(m(2)),
      m(3),                   // measure trống
      withEnding(m(4), "2")
    );
    const blocks = buildRepeatBlocks(s);
    expect(blocks[0].ending2).toEqual([]);
  });
});

// ===========================================================================
// 10. INTEGRATION — bài hoàn chỉnh mô phỏng thực tế
//     Cấu trúc: Intro |: A [1. B :| [2. C ] D Fine | E F §G H DC al Fine
//     (Expand thủ công thành score tuyến tính để test play order)
// ===========================================================================

describe("Integration — bài có đủ repeat + volta", () => {
  /**
   * Layout:
   *  m0: Intro
   *  m1: A (forward)
   *  m2: A tiếp
   *  m3: B / ending 1 / backward
   *  m4: C / ending 2
   *  m5: D
   *  m6: E
   *
   * Kỳ vọng: 0, 1, 2, 3, 1, 2, (skip 3), 4, 5, 6
   */
  const s = score(
    m(1),                         // 0: Intro
    withForward(m(2)),            // 1: A
    m(3),                         // 2: A tiếp
    withBackwardEnding1(m(4)),    // 3: B (ending1 + backward)
    withEnding(m(5), "2"),        // 4: C (ending2)
    m(6),                         // 5: D
    m(7)                          // 6: E
  );

  it("buildRepeatBlocks: 1 block [1→3], ending1=[3], ending2=[4]", () => {
    const blocks = buildRepeatBlocks(s);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ start: 1, end: 3, ending1: [3], ending2: [4] });
  });

  it("thứ tự chơi đúng: 0 1 2 3 1 2 4 5 6", () => {
    expect(playedIndices(buildPlayOrder(s))).toEqual([0, 1, 2, 3, 1, 2, 4, 5, 6]);
  });

  it("ending 1 (index 3): chơi lần 1, skip lần 2", () => {
    const order = buildPlayOrder(s);
    const e1 = order.filter((o) => o.measureIndex === 3);
    expect(e1[0].skipped).toBe(false);
    expect(e1[1].skipped).toBe(true);
  });

  it("ending 2 (index 4): chỉ xuất hiện 1 lần và không bị skip", () => {
    // buildPlayOrder nhảy thẳng đến ending 2 sau khi backward xong pass cuối
    // → ending 2 chỉ được đi qua đúng 1 lần, không có lần "gặp tuyến tính" trước đó
    const order = buildPlayOrder(s);
    const e2 = order.filter((o) => o.measureIndex === 4);
    expect(e2).toHaveLength(1);
    expect(e2[0].skipped).toBe(false);
    expect(e2[0].reason).toBe("play ending2");
  });

  it("Intro (index 0) chỉ chơi đúng 1 lần", () => {
    const order = buildPlayOrder(s);
    expect(order.filter((o) => o.measureIndex === 0 && !o.skipped)).toHaveLength(1);
  });
});
