/**
 * CLEAN-01 快捷清理预设（纯函数，只展开筛选条件，不触碰删除与勾选）。
 *
 * 安全不变量（所有预设共享）：
 *   1. 排除运行中的会话（row.running !== true 且必须有可信运行态来源，非猜测）；
 *   2. 排除已置顶会话；若置顶集合本身不可读（pinnedKnown=false），保守不给推荐候选；
 *   3. 排除身份不明（classification === 'unknown'）的会话；
 *   4. 涉及时间年龄的规则：lastActivity = updatedAt ?? createdAt，任一缺失（非有限数字）
 *      都一律排除，绝不把「不知道最后时间」当成「很久以前」；
 *   5. 空会话预设必须有宿主明确 row.blank === true 证据。
 */

export const DAY_MS = 86_400_000;

export const PRESET_META = Object.freeze({
  blank: { labelZh: "空会话清理", labelEn: "Blank sessions" },
  "archived-30d": { labelZh: "30 天未活动的已归档", labelEn: "Archived ≥30 days inactive" },
  "archived-90d": { labelZh: "90 天未活动的已归档", labelEn: "Archived ≥90 days inactive" },
  "project-archived": { labelZh: "当前项目内已归档", labelEn: "Archived in project" },
  "idle-30d": { labelZh: "30 天未活动", labelEn: "Inactive ≥30 days" },
  "idle-90d": { labelZh: "90 天未活动", labelEn: "Inactive ≥90 days" },
});

export function isPresetKey(value) {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(PRESET_META, value);
}

/**
 * 把 preset 展开成：下拉框对应参数 overrides + 内部过滤规则 rules。
 * @returns {null | {key: string, overrides: object, rules: {archivedOnly?: boolean, blankOnly?: boolean, maxLastActivityMs?: number, excludeIneligible: boolean}}} 
 */
export function expandPreset(preset, request = {}, now = Date.now()) {
  if (!isPresetKey(preset)) return null;
  switch (preset) {
    case "blank":
      return {
        key: preset,
        overrides: { blank: "only", running: false, pinned: false },
        rules: { blankOnly: true, excludeIneligible: true },
      };
    case "archived-30d":
      return {
        key: preset,
        overrides: { archived: "only", running: false, pinned: false },
        rules: { archivedOnly: true, maxLastActivityMs: now - 30 * DAY_MS, excludeIneligible: true },
      };
    case "archived-90d":
      return {
        key: preset,
        overrides: { archived: "only", running: false, pinned: false },
        rules: { archivedOnly: true, maxLastActivityMs: now - 90 * DAY_MS, excludeIneligible: true },
      };
    case "project-archived": {
      const project = typeof request.project === "string" && request.project.trim() !== "" ? request.project : null;
      // 未指定项目时绝不退化成「全库已归档」：projectRequired 恒为 true（preset 固有约束），
      // 缺项目时 overrides 给一个不可能的 project 值同时 rules 也拒绝无项目行。
      return {
        key: preset,
        overrides: { archived: "only", running: false, pinned: false },
        rules: { archivedOnly: true, projectRequired: true, excludeIneligible: true },
      };
    }
    case "idle-30d":
      return {
        key: preset,
        overrides: { running: false, pinned: false },
        rules: { maxLastActivityMs: now - 30 * DAY_MS, excludeIneligible: true },
      };
    case "idle-90d":
      return {
        key: preset,
        overrides: { running: false, pinned: false },
        rules: { maxLastActivityMs: now - 90 * DAY_MS, excludeIneligible: true },
      };
    default:
      return null;
  }
}

/** 可信最后活动时间（updatedAt 优先，缺失回退 createdAt；两者皆无有效毫秒则 null）。 */
export function lastActivityMs(row) {
  const u = row?.updatedAt;
  if (typeof u === "number" && Number.isFinite(u)) return u;
  const c = row?.createdAt;
  if (typeof c === "number" && Number.isFinite(c)) return c;
  return null;
}

/** 判断一行是否满足预设的安全与阈值规则（纯函数）。 */
export function matchesPresetRules(row, rules, ctxInfo) {
  if (rules.projectRequired === true && (typeof ctxInfo.wantProjectKey !== "string" || ctxInfo.wantProjectKey === "")) return false;
  if (rules.blankOnly === true && row.blank !== true) return false;
  if (rules.archivedOnly === true && row.archived !== true) return false;
  if (rules.excludeIneligible === true) {
    if (ctxInfo.pinnedKnown === false) return false; // 置顶状态不可读 → 不给推荐删除候选
    if (row.running !== false) return false;         // running 非明确 false 一律排除
    if (ctxInfo.pinnedIds?.has(row.sessionId) === true) return false;
    if (row.classification === "unknown") return false;
  }
  if (rules.maxLastActivityMs !== undefined) {
    const at = lastActivityMs(row);
    if (at === null) return false;         // 缺失可信活动时间不当过旧
    if (at > rules.maxLastActivityMs) return false; // 边界含等于（恰好满 N 天算未活动满 N 天）
  }
  return true;
}