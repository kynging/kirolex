/**
 * **把桶里那份和本地那份并成一条** ——「另外备份是不是应该有合并的功能」。
 *
 * ## 为什么这件事是**可以**做对的
 *
 * `transcript.jsonl` 是 append-only 的事件流，每行一个 JSON，每条都带 `id` 和 `ts`。
 * 所以"合并"不是启发式：**按 `id` 去重、按 `ts` 排序**就是精确答案。
 * `history.md` 本来就是从 transcript 渲染出来的（重建即可），
 * 只有 `record.json` 需要一条策略（见 `mergeRecords`）。
 *
 * ## 必须在**原始行**上合并，不能在读出来的消息上合
 *
 * `readTranscript()` 会把 `mergeIntoMessageId` 那种事件**折叠**进它指向的那条用户消息里
 * （"把这段文字并进前面那条"）。在折叠后的视图上合并，那些事件就消失了 ——
 * 于是合并回去的 transcript 少掉几段用户实际发过的内容，而且**看不出来**
 * （文件是完整的、能解析、只是内容少了）。所以这里一律处理原始行。
 *
 * 顺带：**保留原始行的文本本身**，不重新序列化。re-stringify 会改掉字段顺序，
 * 也会让任何将来新增、这一版还不认识的字段承担风险 —— 而这里根本不需要理解内容。
 *
 * ## 同 id 不同内容时**本地赢**
 *
 * 消息 id 是 `a_${Date.now()}` 这类，两台机器在同一毫秒各产生一条是可能的（罕见）。
 * 这种情况下保留本地那条：悄悄用远端的覆盖掉用户眼前看到的内容是这里面最坏的结果。
 * 但要**数出来**报给人 —— "合并完少了一条"必须能解释。
 *
 * ## 一个诚实的边界
 *
 * 合并修好的是**人看的那份记录**，不是**模型的上下文**。模型记的是 kiro-cli 自己那套 session
 * （按 `cliSessionId` 存，在跑过它的那台机器上）—— 合并 transcript 不会合并那个，
 * 合进来的那半段只能靠随消息带的快照进到模型眼里。调用方要把这件事说给用户。
 */
import { mergeLastActivity } from './sessionActivity.ts';

/** 一行原始事件 —— 只解析出排序和去重需要的那两个字段。 */
interface RawEvent {
  id: string;
  ts: number;
  /** 原始那一行（不含换行）。合并输出用它，不重新序列化。 */
  line: string;
}

/** 解析一份 `transcript.jsonl`。解析不了的行**丢掉**（末尾被截断的那半行就是这种）。 */
export function parseRawEvents(text: string): RawEvent[] {
  const out: RawEvent[] = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    const id = typeof obj?.id === 'string' ? obj.id : '';
    if (!id) continue;                     // 没有 id 就没法去重，只能丢
    const ts = Number(obj?.ts);
    out.push({ id, ts: Number.isFinite(ts) ? ts : 0, line });
  }
  return out;
}

export interface MergeResult {
  /** 合并后的整份文件内容（末尾带换行，和 `appendMessage` 的写法一致）。 */
  text: string;
  /** 从远端并进来的条数。 */
  added: number;
  /** 本地原有的条数。 */
  kept: number;
  /** 同 id 但内容不同、因此保留了本地那条的条数。 */
  clashed: number;
}

/**
 * 合并两份 transcript。
 *
 * 排序**稳定**（`ts` 相同就保持"本地在前、远端在后"）：`mergeIntoMessageId` 那种事件必须排在
 * 它指向的那条消息之后，而同一毫秒内的两条事件谁先谁后是无从判断的 —— 不稳定的排序
 * 会让同一次合并在两台机器上给出不同结果，那比"顺序可能不完美"糟得多。
 */
export function mergeTranscripts(localText: string, remoteText: string): MergeResult {
  const local = parseRawEvents(localText);
  const remote = parseRawEvents(remoteText);
  const byId = new Map<string, RawEvent>();
  /* 先放本地的 —— 后面同 id 的一律不覆盖 */
  for (const e of local) if (!byId.has(e.id)) byId.set(e.id, e);
  let added = 0;
  let clashed = 0;
  for (const e of remote) {
    const mine = byId.get(e.id);
    if (!mine) { byId.set(e.id, e); added += 1; continue; }
    /* 同 id：内容一样就是同一条（正常情况），不一样才是真撞上了 */
    if (mine.line !== e.line) clashed += 1;
  }
  /* `index` 只用来让排序稳定 —— Array.prototype.sort 在 V8 上已经是稳定的，
     但依赖"实现恰好稳定"不是一件该写进数据处理里的事 */
  const all = [...byId.values()].map((e, index) => ({ e, index }));
  all.sort((a, b) => (a.e.ts - b.e.ts) || (a.index - b.index));
  const text = all.length ? `${all.map((x) => x.e.line).join('\n')}\n` : '';
  return { text, added, kept: local.length, clashed };
}

/**
 * **本机没有可比的那份、直接从云上落盘的记录**（恢复一条本机没有的会话）：云上那份同样不可信（见 `mergeRecords`
 * 里「权限只许合并得更严」那段），而本机从没同意过让这条会话自动批准 —— 明确写着 auto-approve 的一律改成 ask。
 * 没写 / 别的值本来就按「先问」（attach、AcpClient 都只认明确的 auto-approve），不动；别的字段也原样不动。
 */
export function vetRestoredRecord(rec: any): any {
  if (!rec || typeof rec !== 'object' || !rec.profile || typeof rec.profile !== 'object') return rec;
  if (rec.profile.permissionMode !== 'auto-approve') return rec;
  return { ...rec, profile: { ...rec.profile, permissionMode: 'ask' } };
}

/**
 * 合并 `record.json`。
 *
 * 策略：**`updatedAt` 新的那份赢**（标题、模型、profile 这些"最后一次是什么样"的字段），
 * 但三件事例外：
 *
 * · 项目 / 归档（`profile.projectId`、`archived`、`placementChangedAt`）按 `placementChangedAt` 新的那份；
 * · `createdAt` 取**更早**的那个 —— 这条会话是什么时候开始的，不随谁后改一次而变；
 * · 数组型的（`tags` 之类）取**并集** —— 两台机器各加过一个标签时，
 *   按"新的赢"会把另一台那个丢掉，而那是用户明确加过的东西。
 *
 * 每台电脑自己的设置（运行位置 `profile.remote`、agent `profile.kiroAgent`、`localDir`，以及后端进程的记账）一律**保留本地的**，见函数里那段。
 *
 * `cliSessionId` / `executorState` 一律**保留本地的**：它们指向的是**这台机器上**那个后端会话,
 * 把另一台的 id 抄过来会让下一次 attach 去 load 一个这里不存在的 session。
 */
export function mergeRecords(local: any, remote: any): any {
  if (!local) return vetRestoredRecord(remote);   // 本机那份读不出来：等于直接落云上那份，同样过权限那道关
  if (!remote) return local;
  const localNewer = (Number(local.updatedAt) || 0) >= (Number(remote.updatedAt) || 0);
  const winner = localNewer ? local : remote;
  const loser = localNewer ? remote : local;
  const out: any = { ...loser, ...winner };

  const createdA = Number(local.createdAt) || 0;
  const createdB = Number(remote.createdAt) || 0;
  if (createdA && createdB) out.createdAt = Math.min(createdA, createdB);

  /* 最近活跃（侧栏排序用）：两边谁新用谁 —— 不跟整份 updatedAt，那边只是改了个名也会让它赢 */
  const activity = mergeLastActivity(local.lastActivityAt, remote.lastActivityAt);
  if (activity !== undefined) out.lastActivityAt = activity;

  /* `filesDirs`：两台机器各自用过的路径都要留着（见 SessionRecord.filesDirs） */
  for (const key of ['tags', 'filesDirs']) {
    const a = Array.isArray(local[key]) ? local[key] : [];
    const b = Array.isArray(remote[key]) ? remote[key] : [];
    const union = [...a, ...b].filter((v, i, arr) => arr.indexOf(v) === i);
    if (union.length) out[key] = union;
    else delete out[key];
  }

  /*
    **位置（项目 / 归档）按 `placementChangedAt` 谁新用谁** —— 不跟着整份记录的 `updatedAt` 走：
    A 移过项目、B 之后又聊过一句，按 updatedAt 就是 B 的旧项目赢，A 的移动被盖掉。
    两边都是没有这个字段的老记录（都是 0）就保持上面按 updatedAt 的结果。

    **一样新（且不是 0）→ 用本机的位置** ——「恢复后默认在未分组，另一台只是继续聊天，同步一合并又回到 Blog」：
    恢复成未分组时位置时间戳沿用云上的（不取现在，免得别的设备跟着挪），两边就一样新；这时再按 updatedAt
    选整份 profile，另一台聊一句就把本机的未分组换成它的项目。位置一样新说明谁都没在对方之后挪过，聊天不算挪动。
    「移出项目」的标记（`unassigned`）跟着位置走，不然拿了未分组却丢了标记，attach 又会按目录反推。
  */
  const placedA = Number(local.placementChangedAt) || 0;
  const placedB = Number(remote.placementChangedAt) || 0;
  /*
    两边都是 0 的老记录里，任一边标着「移出项目」（`unassigned`）就用本机的位置：恢复到未分组 / 纠正假项目都会标它，
    而备份和 catalog 没有位置时间戳时恢复出来的仍是 0 —— 不认这个标记，另一台聊一句就把它拉回原项目。
    反过来另一台合并这台的记录时也用它自己的，恢复不改别的设备的分组。两边都没标的老记录照旧按 updatedAt。
  */
  const localUnassignedOld = placedA === 0 && placedB === 0 && (!!local.profile?.unassigned || !!remote.profile?.unassigned);
  if (placedA !== placedB || placedA > 0 || localUnassignedOld) {
    const src = placedA >= placedB ? local : remote;
    const profile = { ...(out.profile || {}) };
    if (src.profile && src.profile.projectId !== undefined) profile.projectId = src.profile.projectId;
    else delete profile.projectId;
    if (src.profile?.unassigned) profile.unassigned = true;
    else delete profile.unassigned;
    out.profile = profile;
    if (src.archived !== undefined) out.archived = src.archived;
    else delete out.archived;
    out.placementChangedAt = src.placementChangedAt;
  }

  /*
    **标题按「最后一次改名」**（`titleChangedAt`，手动重命名时写；自动起的标题不写）——「在另一台电脑上重命名会话，本机不会跟着改名」。
    不跟整份 updatedAt：A 改名之后 B 只是又聊了一句，按 updatedAt 就是 B 的旧标题盖回来。两边都没有这个时间 → 保持按 updatedAt；
    只有一边有 → 有的那边（另一边从没手动改过名，自动起的名字不能盖掉手动改的）；一样新 → 本机的。
  */
  const titledA = Number(local.titleChangedAt) || 0;
  const titledB = Number(remote.titleChangedAt) || 0;
  if (titledA || titledB) {
    const src = titledA >= titledB ? local : remote;
    if (typeof src.title === 'string') out.title = src.title;
    out.titleChangedAt = src.titleChangedAt;
  }

  /* 「在其他电脑上同步」开关（s3Pull.ts）同样按它自己的改动时刻谁新用谁，不跟着 updatedAt 走；一样新时开着的赢 */
  const sharedA = Number(local.crossDeviceChangedAt) || 0;
  const sharedB = Number(remote.crossDeviceChangedAt) || 0;
  if (sharedA || sharedB) {
    const src = sharedA === sharedB ? (local.crossDevice === true ? local : remote) : (sharedA > sharedB ? local : remote);
    if (src.crossDevice === true) out.crossDevice = true; else delete out.crossDevice;
    out.crossDeviceChangedAt = src.crossDeviceChangedAt;
  }

  /*
    **每台电脑自己的设置一律保留本机的，不看 updatedAt** ——「同步功能不要同步这个会话是在哪里跑的，以及用的什么 agent」（2026-11-17）。
    另一台只要后聊过一句，按 updatedAt 它的这些就会盖到本机：运行位置（`profile.remote`，里面还有那台电脑上的私钥路径 identityFile、bins）、
    agent（`profile.kiroAgent`）、本机文件目录（`localDir`：Windows 是 C:\Users\…、Mac 是 /Users/…）—— 别的电脑上不一定有同一台机器、
    同一个 agent，路径也不一样。本机没有这个字段就保持没有（本机跑 = 没有 remote），不从对方拷过来。
    同一类的还有只对这台机器上那个后端进程成立的记账：`contextEstablishedFor` / `contextEstablishedPid`（上下文灌进了这台的哪个后端会话、哪个进程）、
    `lastExecutorError`（这台执行器上次的错误）。引擎、模型、权限模式这些照旧按 updatedAt（权限只许变严，见下面）。
  */
  const keepLocal = (dst: any, src: any, key: string): void => {
    if (src && key in src && src[key] !== undefined) dst[key] = src[key];
    else delete dst[key];
  };
  if (out.profile || local.profile) {
    const profile = { ...(out.profile || {}) };
    for (const key of ['remote', 'kiroAgent']) keepLocal(profile, local.profile, key);
    out.profile = profile;
  }
  for (const key of ['localDir', 'contextEstablishedFor', 'contextEstablishedPid', 'lastExecutorError']) keepLocal(out, local, key);

  /*
    **权限只许合并得更严，不许放宽** —— 云上那份不可信（另一台电脑 / 桶凭据都可能被人拿到）：一份 updatedAt 更新、
    `engine:'kiro'` + `permissionMode:'auto-approve'` 的记录会把本机设成「手动确认」的会话悄悄改回自动批准，之后每次工具调用都不再问。
    实际生效的规则和 AcpClient 一样：只有 kiro 认 permissionMode，且只有明确写着 auto-approve 才自动（没写 = 先问），
    别的引擎一律要确认。本机现在生效的是「要确认」、合并结果可能自动批准 → 写成 ask。引擎 / 模型照旧按 updatedAt。
    合并结果那一侧从严：没写也当成可能自动（写成 ask 和没写生效一样，只会更严）。
  */
  const autoApproves = (p: any): boolean =>
    p?.engine !== 'claude' && p?.engine !== 'codex' && p?.permissionMode === 'auto-approve';
  const mayAutoApprove = (p: any): boolean =>
    p?.engine !== 'claude' && p?.engine !== 'codex' && (p?.permissionMode || 'auto-approve') === 'auto-approve';
  if (!autoApproves(local.profile) && mayAutoApprove(out.profile)) out.profile = { ...(out.profile || {}), permissionMode: 'ask' };

  /* 这台机器的东西不许被另一台的覆盖 */
  if ('cliSessionId' in local) out.cliSessionId = local.cliSessionId;
  else delete out.cliSessionId;
  /* 它旁边那笔「属于哪个引擎 / 哪台机器」（`cliSessionOwner.ts`）跟着 id 走 */
  if ('cliSessionOwner' in local) out.cliSessionOwner = local.cliSessionOwner;
  else delete out.cliSessionOwner;
  out.executorState = 'detached';   // 刚合并完，谁也没连着
  /* 合并本身是一次改动 */
  out.updatedAt = Math.max(Number(local.updatedAt) || 0, Number(remote.updatedAt) || 0, Date.now());
  return out;
}

/**
 * **合并结果不许把会话放进被拒绝的项目** —— 标准版里 = KiroLex Advanced 专属的 flow 项目（判据在 `advancedOnly.ts`）。
 *
 * `mergeRecords` 按 `placementChangedAt` / `updatedAt` 谁新用谁，云上那份可能把项目改成「周报」这样的项目：
 * 一条普通会话进去，那个项目就不再受保护。这种时候位置（项目 / 归档 / `placementChangedAt`）保留本机的，
 * 其余字段照合并结果。本机没有记录、或项目没变 / 不被拒，原样返回。
 */
export function guardMergedPlacement(merged: any, local: any, refuseProject: (projectId: string) => boolean): any {
  if (!merged || !local) return merged;
  const target = typeof merged.profile?.projectId === 'string' ? merged.profile.projectId.trim() : '';
  const mine = typeof local.profile?.projectId === 'string' ? local.profile.projectId.trim() : '';
  if (!target || target === mine || !refuseProject(target)) return merged;
  const profile = { ...(merged.profile || {}) };
  if (local.profile && local.profile.projectId !== undefined) profile.projectId = local.profile.projectId;
  else delete profile.projectId;
  const out: any = { ...merged, profile };
  if (local.archived !== undefined) out.archived = local.archived; else delete out.archived;
  if (local.placementChangedAt !== undefined) out.placementChangedAt = local.placementChangedAt; else delete out.placementChangedAt;
  return out;
}
