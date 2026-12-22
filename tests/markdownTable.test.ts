// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Unit port of the table cases in macOS scripts/markdown_table_checks.py:
// density allocation, multi-row cumulative demand, compact shrink-to-fit,
// overflow, unbroken-code caps, table-row parsing, and streaming anti-jitter.

import { beforeEach, describe, expect, it } from "vitest";
import {
  clearMarkdownTableCaches,
  measureCell,
  measureColumns,
  normalizeTableCell,
  resolveTablePlan,
  solveColumns,
  tableCells,
  tableDelimiterAlignments,
} from "../src/renderer/markdownTable";

const denseHeader = [
  "层级",
  "承载位置",
  "解决什么问题",
  "具体放哪些东西（从 Tivano / Turna 择优合流）",
];
const denseRows = [
  [
    "L1 协议契约层<br>（统一规范源）",
    "核心仓库 `contracts/` 目录",
    "统一字段定义与版本号，避免双端漂移",
    "1. 发布与版本清单：将 Tivano 的 `project.yml` 构建设置与 Turna 的 `Cargo.toml`、`release.toml` 渠道配置收口到同一份权威声明，发布脚本与本地打包流程只读这一源头，杜绝版本漂移与渠道参数不一致；<br>2. 跨端协议测试向量：将流式分帧、会话恢复、工具权限审批、错误归类与 Markdown 表格边界样例统一沉淀到 `test-vectors.json`，两端离线回归门禁共享同一套夹具，任何解析分歧都能在合并前暴露；<br>3. 兼容与迁移守卫：明确保留向后只升级契约、敏感字段脱敏规则与默认安全边界，让 Tivano 与 Turna 并行演进时始终维持一致的数据格式与验证基线。",
  ],
  [
    "L2 运行桥接层<br>（进程与通道）",
    "本地网关 `runtime/` 适配器",
    "收敛超时回收与事件队列背压策略",
    "1. 会话驱动收敛：将 CLI 启动参数、环境变量脱敏与异常退出归类抽成共享规范，复用 `release.toml` 里的通道开关与默认超时配置；<br>2. 协议帧与背压校验：围绕 `test-vectors.json` 校验分片 JSON、超大输出截断与重连恢复路径，避免单端出现队列无限增长；<br>3. 工程构建接线：在 `project.yml` 与 `Cargo.toml` 中保留一致的只读验证入口，确保离线检查随时可复现。",
  ],
];

describe("markdown table layout solver (macOS markdown_table_checks port)", () => {
  beforeEach(() => clearMarkdownTableCaches());

  it("allocates constrained width by cumulative density and respects readable floors", () => {
    const bounds = measureColumns(denseHeader, denseRows, 15, 13);
    const plan = resolveTablePlan({
      header: denseHeader,
      rows: denseRows,
      availableWidth: 684,
      pointSize: 15,
      codePointSize: 13,
      streaming: false,
    });
    expect(plan.columnWidths).toHaveLength(4);
    expect(plan.overflows).toBe(false);
    const colSum = plan.columnWidths.reduce((a, b) => a + b, 0);
    expect(Math.abs(colSum + 3 * 17 - 684)).toBeLessThanOrEqual(2);
    expect(plan.columnWidths[3]!).toBeGreaterThanOrEqual(colSum * 0.45);
    expect(plan.columnWidths[3]!).toBeGreaterThanOrEqual(plan.columnWidths[0]! * 2.2);
    for (const [i, floor] of [55, 80, 90].entries()) {
      expect(plan.columnWidths[i]!).toBeGreaterThanOrEqual(floor);
      expect(plan.columnWidths[i]!).toBeLessThanOrEqual(bounds.maximums[i]!);
    }
  });

  it("gives a consistently dense column more width than a single-outlier column", () => {
    const header = ["偶发备注", "每行说明"];
    const rows = [
      [
        "这一行单独带有一条稍微长一点的补充备注说明文字用于测试单行峰值与多行累计密度的关系",
        "每一行都稳定承载一段中等偏长的功能职责与边界说明文字内容",
      ],
      ...Array.from({ length: 7 }, () => [
        "—",
        "每一行都稳定承载一段中等偏长的功能职责与边界说明文字内容",
      ]),
    ];
    const plan = resolveTablePlan({
      header,
      rows,
      availableWidth: 460,
      pointSize: 15,
      codePointSize: 13,
      streaming: false,
    });
    expect(plan.columnWidths[1]!).toBeGreaterThan(plan.columnWidths[0]!);
  });

  it("shrinks a compact table to its natural width instead of stretching", () => {
    const plan = resolveTablePlan({
      header: ["状态", "耗时"],
      rows: [["成功", "12 ms"]],
      availableWidth: 680,
      pointSize: 15,
      codePointSize: 13,
      streaming: false,
    });
    expect(plan.columnWidths).toHaveLength(2);
    expect(plan.overflows).toBe(false);
    expect(plan.tableWidth).toBeLessThan(260);
  });

  it("overflows at minimum widths when even those cannot fit", () => {
    const header = [
      "Environment",
      "Configuration",
      "Throughput",
      "LatencyP99",
      "Checkpoint",
      "Concurrency",
      "MemoryBudget",
      "RecoveryMode",
    ];
    const rows = [
      [
        "production",
        "strict-mode",
        "14200req/s",
        "18.4ms",
        "snapshot-v4",
        "workers=16",
        "2048MB",
        "automatic",
      ],
      [
        "staging",
        "canary-flag",
        "8450req/s",
        "24.1ms",
        "snapshot-v3",
        "workers=8",
        "1024MB",
        "manual-gate",
      ],
    ];
    const bounds = measureColumns(header, rows, 15, 13);
    const minSum = bounds.minimums.reduce((a, b) => a + b, 0) + (header.length - 1) * 17;
    expect(minSum).toBeGreaterThan(520);
    const plan = resolveTablePlan({
      header,
      rows,
      availableWidth: 520,
      pointSize: 15,
      codePointSize: 13,
      streaming: false,
    });
    expect(plan.columnWidths).toHaveLength(8);
    expect(plan.overflows).toBe(true);
    expect(plan.tableWidth).toBeGreaterThan(520);
    for (let i = 0; i < 8; i++) {
      expect(plan.columnWidths[i]).toBe(Math.ceil(bounds.minimums[i]!));
    }
  });

  it("caps the minimum width of a long unbroken inline-code token", () => {
    const metrics = measureCell(
      "`packages/streamdown/lib/components/very_long_identifier_name_without_spaces.tsx`",
      15,
      13,
      false,
    );
    expect(metrics.minWidth).toBeLessThanOrEqual(220);
    expect(metrics.minWidth).toBeGreaterThan(0);
    expect(metrics.maxWidth).toBeGreaterThan(metrics.minWidth);
  });

  it("parses escaped pipes, inline-code pipes, alignments, and <br> normalization", () => {
    const headerLine = "| Left | Center | Right |";
    const delimiter = "| :--- | :---: | ---: |";
    const row = "| a \\| b | `x | y` | first <br> second <BR /> `keep <br>` |";
    expect(tableCells(headerLine)).toEqual(["Left", "Center", "Right"]);
    expect(tableDelimiterAlignments(delimiter)).toEqual(["leading", "center", "trailing"]);
    const cells = tableCells(row);
    expect(cells).toHaveLength(3);
    expect(cells[0]).toBe("a | b");
    expect(cells[1]).toBe("`x | y`");
    expect(normalizeTableCell(cells[2]!)).toBe("first\nsecond\n`keep <br>`");
    expect(normalizeTableCell("literal \\<br> tag")).toBe("literal \\<br> tag");
    expect(normalizeTableCell("escaped slash \\\\<br> next")).toBe("escaped slash \\\\\nnext");
  });

  it("solveColumns keeps natural, constrained, and overflowing regimes exact", () => {
    expect(solveColumns([20, 30], [40, 50], [], 200, 10)).toEqual({
      columnWidths: [40, 50],
      tableWidth: 100,
      overflows: false,
    });
    expect(solveColumns([80, 90], [200, 220], [], 100, 10).overflows).toBe(true);
    const constrained = solveColumns([40, 40], [100, 300], [100, 900], 240, 20);
    expect(constrained.overflows).toBe(false);
    expect(constrained.tableWidth).toBe(240);
    expect(constrained.columnWidths[1]!).toBeGreaterThan(constrained.columnWidths[0]!);
  });

  it("latches streaming column widths across micro-additions and sparse new rows", () => {
    const header = ["模块", "职责", "实现说明"];
    const establishedRow = [
      "状态同步调度器",
      "负责在主线程合并流式增量并缓存测量结果",
      "这里是一段在流式输出末尾持续增长的详细说明，包含 `MarkdownTableSolver` 宽度分配与多行折行测试内容，长度足以迫使三列共同竞争可用宽度。",
    ];
    const input = {
      scopeKey: "stream-check",
      header,
      availableWidth: 640,
      pointSize: 15,
      codePointSize: 13,
      columnSpacing: 17,
      streaming: true,
    };
    const row1Plan = resolveTablePlan({ ...input, rows: [establishedRow] });
    expect(row1Plan.columnWidths).toHaveLength(3);

    const microTailRow = [
      establishedRow[0]!,
      establishedRow[1]!,
      `${establishedRow[2]}。`,
    ];
    const microPlan = resolveTablePlan({ ...input, rows: [microTailRow] });
    expect(microPlan.columnWidths).toEqual(row1Plan.columnWidths);

    const newRowStartPlan = resolveTablePlan({
      ...input,
      rows: [microTailRow, ["渲染", "", ""]],
    });
    expect(newRowStartPlan.columnWidths).toEqual(row1Plan.columnWidths);

    const finalRows = [
      microTailRow,
      [
        "渲染层",
        "顶部对齐与收紧布局",
        "使用自定义布局按列宽精确测量每个单元格并统一顶部对齐，同时支持紧凑表格收紧与超宽表格横向滚动。",
      ],
    ];
    const finalBounds = measureColumns(header, finalRows, 15, 13);
    const exactSolved = solveColumns(
      finalBounds.minimums,
      finalBounds.maximums,
      finalBounds.totals,
      640,
      17,
    );
    const settledPlan = resolveTablePlan({
      scopeKey: input.scopeKey,
      header,
      rows: finalRows,
      availableWidth: 640,
      pointSize: 15,
      codePointSize: 13,
      columnSpacing: 17,
      streaming: false,
    });
    expect(settledPlan.columnWidths).toEqual(exactSolved.columnWidths);
    expect(settledPlan.tableWidth).toBe(exactSolved.tableWidth);
    expect(settledPlan.overflows).toBe(exactSolved.overflows);
  });
});
