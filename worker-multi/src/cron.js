// 精简版 5 字段 cron 解析器，语义与 GitHub Actions schedule 一致（UTC 时间）。
// 支持：* , - / 数字；分(0-59) 时(0-23) 日(1-31) 月(1-12) 周(0-7，0 和 7 都是周日)。
// “日”与“周”同时受限时采用 Vixie cron 的 OR 语义（任一匹配即触发）。

function parseSegment(seg, min, max, fieldName, values) {
  if (!/^[0-9*/-]+$/.test(seg)) {
    throw new Error(`字段 "${fieldName}" 含非法字符: "${seg}"`);
  }
  let step = 1;
  let rangePart = seg;
  const slashIdx = seg.indexOf('/');
  if (slashIdx !== -1) {
    rangePart = seg.slice(0, slashIdx);
    step = parseInt(seg.slice(slashIdx + 1), 10);
    if (!Number.isInteger(step) || step < 1) {
      throw new Error(`字段 "${fieldName}" 步进无效: "${seg}"`);
    }
  }
  let lo = min;
  let hi = max;
  if (rangePart !== '' && rangePart !== '*') {
    const dashIdx = rangePart.indexOf('-');
    if (dashIdx !== -1) {
      lo = parseInt(rangePart.slice(0, dashIdx), 10);
      hi = parseInt(rangePart.slice(dashIdx + 1), 10);
    } else {
      lo = parseInt(rangePart, 10);
      // “5/15”按 Vixie cron 语义：从 5 开始每 15 一直到最大值
      if (slashIdx === -1) hi = lo;
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi)) {
      throw new Error(`字段 "${fieldName}" 值无效: "${seg}"`);
    }
  }
  if (lo < min || hi > max || lo > hi) {
    throw new Error(`字段 "${fieldName}" 超出范围 [${min}-${max}]: "${seg}"`);
  }
  for (let v = lo; v <= hi; v += step) values.add(v);
}

function parseFieldPart(part, min, max, fieldName) {
  const values = new Set();
  // 逗号分隔多段，每段可含范围(-)与步进(/)
  for (const seg of part.split(',')) {
    if (!seg) throw new Error(`字段 "${fieldName}" 含空段: "${part}"`);
    parseSegment(seg, min, max, fieldName, values);
  }
  if (!values.size) throw new Error(`字段 "${fieldName}" 为空: "${part}"`);
  return values;
}

// 解析 cron 表达式，非法时抛出含中文说明的 Error
export function parseCron(expr) {
  if (typeof expr !== 'string' || !expr.trim()) {
    throw new Error('cron 表达式不能为空');
  }
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`cron 需要 5 个字段（分 时 日 月 周），实际 ${parts.length} 个`);
  }
  const minute = parseFieldPart(parts[0], 0, 59, '分');
  const hour = parseFieldPart(parts[1], 0, 23, '时');
  const dom = parseFieldPart(parts[2], 1, 31, '日');
  const month = parseFieldPart(parts[3], 1, 12, '月');
  const dowRaw = parseFieldPart(parts[4], 0, 7, '周');
  const dow = new Set([...dowRaw].map((d) => (d === 7 ? 0 : d)));
  return {
    expr,
    minute,
    hour,
    dom,
    month,
    dow,
    domRestricted: parts[2] !== '*',
    dowRestricted: parts[4] !== '*',
  };
}

// 判断某个 UTC 时间是否匹配（整分钟精度）
function cronMatches(date, parsed) {
  if (!parsed.month.has(date.getUTCMonth() + 1)) return false;
  const domOk = parsed.dom.has(date.getUTCDate());
  const dowOk = parsed.dow.has(date.getUTCDay());
  let dayOk;
  if (parsed.domRestricted && parsed.dowRestricted) dayOk = domOk || dowOk;
  else if (parsed.domRestricted) dayOk = domOk;
  else if (parsed.dowRestricted) dayOk = dowOk;
  else dayOk = true;
  if (!dayOk) return false;
  return parsed.hour.has(date.getUTCHours()) && parsed.minute.has(date.getUTCMinutes());
}

// 从 fromMs 所在分钟槽（含）往前找最近一个匹配的槽，返回 { slot, ms, iso } 或 null。
// slot = UTC 分钟序号（floor(ms/60000)），用于去重判断。
// 包含当前槽：调度器在整点分钟醒来时（如 09:00:05），当前分钟本身就可能是应触发槽。
export function prevMatchTs(fromMs, parsed, maxLookMinutes = 44640) {
  const startSlot = Math.floor(fromMs / 60000);
  for (let i = 0; i <= maxLookMinutes; i++) {
    const slot = startSlot - i;
    const d = new Date(slot * 60000);
    if (cronMatches(d, parsed)) return { slot, ms: slot * 60000, iso: d.toISOString() };
  }
  return null;
}

// 从 fromMs 往后找下一个匹配的分钟槽（严格未来），返回 { slot, ms, iso } 或 null
export function nextMatchTs(fromMs, parsed, maxLookMinutes = 44640) {
  const startSlot = Math.floor(fromMs / 60000);
  for (let i = 1; i <= maxLookMinutes; i++) {
    const slot = startSlot + i;
    const d = new Date(slot * 60000);
    if (cronMatches(d, parsed)) return { slot, ms: slot * 60000, iso: d.toISOString() };
  }
  return null;
}
