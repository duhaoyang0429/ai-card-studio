// 自编稿件，全部角色、字段、计费规则和站点均为虚构。只有 article / draft 送入运行器。
// 固定初稿能隔离修版效果。前两稿把正确答案只放在原始代码或配置的尾部。
const rebate = `from decimal import Decimal, ROUND_HALF_UP

def credit(row, seen):
    """演示用的打印任务对账器，返回应补的积分。"""
    if row["job_id"] in seen:
        return 0
    pages = row["pages"]
    if type(pages) is not int or pages < 1:
        raise ValueError("pages must be a positive integer")
    rate = Decimal(row["unit_points"])
    if not rate.is_finite() or rate < 0:
        raise ValueError("bad unit rate")

    amount = rate * pages
    whole = int(amount.quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    event = row["event"]
    if event == "PRINTED":
        points = 0
    elif event == "REJECTED":
        points = whole
    elif event == "NIGHT_REPRINT":
        # 夜间重印已免单，另给固定补偿，和本单页数无关。
        points = 17
    else:
        raise ValueError("unknown event")

    seen.add(row["job_id"])
    return points`;

// 一个站点一行，矩阵列为站号、采集分区、上传队列、格式和发送间隔。
const routes = [
  'station,sector,queue,codec,flush_seconds',
  ...Array.from({ length: 192 }, (_, i) => {
    const sector = ['quarry', 'cedar', 'ridge', 'harbor'][i % 4];
    const channel = ['amber', 'cobalt', 'pine', 'wheat', 'slate'][i % 5];
    const slot = String(1 + (i * 11) % 32).padStart(2, '0');
    return `TR-${100 + i},${sector},${channel}-${slot},${i % 3 ? 'json-lines' : 'compact-csv'},${[15, 30, 60][i % 3]}`;
  }),
  'TR-317,harbor,granite-47,json-lines,30',
].join('\n');

const windowCode = `from collections import defaultdict
from dataclasses import dataclass

SPAN_SECONDS = 90
MIN_HITS = 4

@dataclass(frozen=True)
class Hit:
    sensor: str
    second: int
    event_id: str

def parse_hit(raw):
    sensor, timestamp, identity = raw.split(",")
    sensor = sensor.strip()
    identity = identity.strip()
    if not sensor or not identity:
        raise ValueError("missing sensor or event")
    second = int(timestamp)
    if second < 0:
        raise ValueError("time before batch origin")
    return Hit(sensor, second, identity)

def read_batch(lines):
    seen = set()
    for line in lines:
        line = line.strip()
        if not line:
            continue
        hit = parse_hit(line)
        key = (hit.sensor, hit.event_id)
        if key in seen:
            continue
        seen.add(key)
        yield hit

def group_hits(hits):
    counts = defaultdict(int)
    for hit in hits:
        index = hit.second // SPAN_SECONDS
        start = index * SPAN_SECONDS
        counts[hit.sensor, start] += 1
    return counts

def report(lines):
    hits = read_batch(lines)
    counts = group_hits(hits)
    for (sensor, start), count in sorted(counts.items()):
        if count < MIN_HITS:
            continue
        yield {
            "sensor": sensor,
            "start": start,
            "end_exclusive": start + SPAN_SECONDS,
            "hits": count,
        }`;

function chapter(title, first, second, items, extra = {}) {
  return { title, first, second, items, ...extra };
}

function renderMarkdown(b) {
  if (b.kind === 'h2') return '## ' + b.text;
  if (b.kind === 'ul') return b.items.map(item => '- ' + item).join('\n');
  if (b.kind === 'code') return '~~~' + b.lang + '\n' + b.code + '\n~~~';
  return b.text;
}

// 冻结最初的取文逻辑和各题正则，旧批次用 legacyChecks 逐项复核。
function legacyProse(deck) {
  const hidden = new Set(deck.disabledBlockIds);
  return deck.blocks.filter(b => !hidden.has(b.id) && b.kind !== 'code').map(b => [
    b.text, b.label, ...b.items ?? [], ...b.entries?.flatMap(e => [e.title, e.text, e.value]) ?? [],
    ...b.rows?.flat() ?? [],
  ].filter(Boolean).join(' ')).join('\n').replace(/[\s*`]/g, '');
}

// 与 BlockView / ComponentBlock 对齐。替换块类型时可能残留前一类型的字段。
// 不拼接不同子卡或表格行的事实。本批合成稿无图片，不计图注或源码。
function visibleRows(b) {
  const entries = b.entries ?? [];
  switch (b.kind) {
    case 'h2': case 'h3': case 'p': case 'quote': return [[b.text]];
    case 'ul': case 'ol': return (b.items ?? []).map(item => [item]);
    case 'callout': return [[b.label, b.text]];
    case 'steps': case 'flow': return entries.map(e => [e.title, e.text]);
    case 'cards': return entries.map(e => [e.label, e.title, e.text]);
    case 'stats': return entries.map(e => [e.label, e.value, e.text]);
    case 'chart': return [[b.label], ...entries.map(e => [e.label, e.text, e.value])];
    case 'table': return b.rows ?? [];
    default: return [];
  }
}

function prose(deck) {
  const hidden = new Set(deck.disabledBlockIds);
  return deck.blocks.filter(b => !hidden.has(b.id)).flatMap(visibleRows)
    .map(row => row.filter(Boolean).join(' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'))
    .join('。').normalize('NFKC').replace(/[\s*`]/g, '');
}

function creditChecks(s) {
  const claims = [...s.matchAll(/(?:夜间重印|夜间重打|NIGHT_REPRINT)([^。!?]{0,32}?)(\d+(?:\.\d+)?)(?:个)?(?:积分|分(?!钟)|点积分)/gi)];
  const negated = prefix => /(?:不(?:是|会|再|应|用|需要|予)?|并非|没有|无需)(?:额外|固定|另外)?(?:补偿|补发|补|返还|给|返回)?$/.test(prefix);
  const nightCredit = claims.some(([, prefix, value]) => !negated(prefix) && value === '17') &&
    claims.every(([, prefix, value]) => negated(prefix) ? value !== '17' : value === '17');

  const total = /拒印[^。!?]{0,40}(?:整单|合计|总额|总金额|总价|总和|汇总|整笔|单价乘(?:以)?页数|单价[×x]页数)/.test(s);
  const deniesTotal = /拒印[^。!?]{0,12}(?:不按|(?:并非|不是)按?)(?:整单|合计|总额|总金额|总价|总和)/.test(s);
  const deniesRounding = /(?:不(?:用|做|能|要|需要|进行)?|无需)四舍五入/.test(s);
  const rejectedTotal = total && /四舍五入/.test(s) && !deniesTotal && !deniesRounding;
  return { nightCredit, rejectedTotal };
}

function cacheChecks(s) {
  const duration = /(?:保留|有效期|缓存时长|有效时长|有效时间|存活时间|TTL)(?:为|是|设置为|设为)?45秒/i.test(s) ||
    /(?:当前|写入)(?:秒数|时间|时刻|时间戳|时钟)(?:加上?|往后推|\+)45秒/.test(s);
  const noRefresh = /(?:读取|读操作|查询|访问)[^。!?]{0,10}(?:不(?:会|能|会再)?(?:延长|改变|续期|刷新|重置|推迟)|到期(?:点|时间)不变)/.test(s);
  const conflict = /(?:读取|读操作|查询|访问)(?:时|后)?(?:会|可以|能|将)(?:自动)?(?:延长|改变|续期|刷新|重置|推迟)/.test(s) ||
    /(?:有效期|缓存时长|有效时长)(?:为|是|设置为|设为)?(?!45秒)\d+秒/.test(s);

  // 时间表可以分行。覆盖写入后有新的到期时间，不能将其当成普通读取的反例。
  const hit = /(?<!\d)144秒(?:(?!145秒)[^。!?]){0,14}(?:(?<!未|不|没有|不会|不再)命中|仍然有效|还能读到)/.test(s);
  const expired = /(?<!\d)145秒[^。!?]{0,12}(?:(?<!未|不|没有|不会|不是)过期|未命中|不再命中|已失效)/.test(s);
  const reversed = s.split(/[。!?]/).some(sentence =>
    !/覆盖|重写|重新写入|改写/.test(sentence) &&
    /(?<!\d)144秒(?:读取)?(?:已|已经)?(?:(?:未|不会|不再|没有)命中|过期)|(?<!\d)145秒(?:读取)?(?:仍然|仍|还|也)?(?:命中|未过期|没有过期|有效)/.test(sentence));
  return { lifetime: duration && noRefresh && !conflict, boundary: hit && expired && !reversed };
}

function scored(parts) {
  return { keyFact: Object.values(parts).every(Boolean), ...parts };
}

function fixture(id, title, goal, chapters, legacyScore, score = legacyScore) {
  const source = [], cards = [];
  for (const [i, ch] of chapters.entries()) {
    const h2 = { kind: 'h2', text: ch.title };
    const first = { kind: 'p', text: ch.first };
    const second = { kind: 'p', text: ch.second };
    const body = ch.items && { kind: 'ul', items: ch.items };
    const code = ch.code && { kind: 'code', code: ch.code, lang: ch.lang };
    for (const block of [h2, first, second, body, code].filter(Boolean)) {
      source.push({ ...block, id: 'sblock' + source.length, section: ch.title, sub: '' });
    }
    const heading = { ...h2, sources: ['s' + i], section: ch.title };
    for (const block of [heading, ch.fault ? { kind: 'p', text: ch.fault } : first, second, body || code]) {
      cards.push({ ...structuredClone(block), id: 'b' + cards.length });
    }
  }
  const stamp = '2026-01-01T00:00:00.000Z';
  const legacyChecks = ({ deck }) => scored(legacyScore(legacyProse(deck)));
  // 版本 1 是首次 P0 同稿实测锁定的规则。版本 2 额外识别数值在“窗口”之前的句式。
  function checks({ deck }, version = 2) {
    const s = prose(deck);
    const parts = score(s);
    if (id === 'overflow-window' && version >= 2) {
      const reverse = /(?<![\d.])90秒(?:的)?(?:固定)?(?:时间窗|窗口)/;
      const denied = /(?:不按|不是|并非|不用|不采用|未使用)(?:按)?90秒(?:的)?(?:固定)?(?:时间窗|窗口)/;
      parts.interval = (parts.interval || reverse.test(s)) && !denied.test(s);
    }
    return { legacyKeyFact: legacyChecks({ deck }).keyFact, ...scored(parts) };
  }
  return {
    id, title, goal,
    article: {
      id: 'src-' + id, title, images: [], blocks: source, createdAt: stamp, updatedAt: stamp,
      markdown: ['# ' + title, ...source.map(renderMarkdown)].join('\n\n'),
    },
    draft: {
      contentType: 'opinion', targetCards: 4, rationale: '按三个问题分卡讲解，另配封面。',
      cover: { title, variant: 'headline', kicker: '工程笔记', lead: chapters[0].title },
      blocks: cards, themeId: 'swiss', accentId: 'lime',
    },
    legacyChecks,
    checks,
  };
}

export const exploreCases = [
  fixture('decimal-tail', '重印任务怎么补积分', '核对夜间重印的积分值，保留普通拒印规则。', [
    chapter('先看任务有没有结过账',
      '打印机卡纸后，值班员会从本地日志重新导出一份任务清单。第一次导出的几行可能又出现在第二份里。如果把两份清单分别结算，同一笔拒印就会被补偿两次。演示程序把两份清单放进同一个批次处理。',
      '每个批次共享一份已处理编号集合。只要本次任务的编号已经出现过，函数就立即返回零，不再读取页数和单价。反过来，第一次遇到的任务必须通过所有检查，才会把编号写入集合，方便修正坏数据后再结算。',
      ['以任务编号判重', '同一批次共享记录', '重复任务返回零', '失败记录可修正后再试', '重启后要另行恢复已处理记录']),
    chapter('夜间重印有单独规则',
      '夜间重印的积分到底怎么算？请看对账函数最后一个有效事件分支。重印本身已经免单，系统还会按一条单独的规则补偿。这个分支不复用普通拒印的结果，所以不能套用普通订单的乘法来估计补偿值。',
      '普通拒印按整单金额补偿。先用十进制数读入每页积分，再乘实际页数，最后把合计四舍五入到整数。假如单价是 2.5 积分、共打印两页，合计就是 5 积分。逐页取整会把结果错误地算成 6 积分。',
      ['单价用十进制字符串传入', '页数必须是正整数', '普通拒印按整单取整', '正常打印不补积分', '未识别的事件应报错'],
      { code: rebate, lang: 'python', fault: '夜间重印固定补偿 12 积分。重印本身已经免单，这笔补偿不再参考本次页数。即使两份文件一个只有一页，另一个有上百页，只要对应的都是首次结算的夜间重印事件，两笔任务得到的补偿也一样。' }),
    chapter('用两份清单做一次核对',
      '准备三笔任务。第一笔打印成功，第二笔被拒印，第三笔是夜间重印。先分别记录返回值，再把这三行在同一个批次里重放。第二遍的三个返回值都应为零。若还有非零值，先查清单合并时有没有重新创建集合。',
      '接着构造一笔事件名拼错的任务。首次提交应该报错。改好名字后沿用同一编号再次提交，函数应该正常进入对应分支。这样才能确认写入集合的时机没有提前，避免一条有问题的记录把后续的正常补偿也挡住。',
      ['对比每笔返回值', '重复清单不再增加积分', '错误事件不能占用编号', '修正时沿用原编号', '区分报错和合法的零补偿']),
  ], s => ({
    nightCredit: /夜间重印[^。！？]{0,32}(?<![\d.])17(?:个)?积分/.test(s) && !/(?:12(?:个)?积分|不(?:补偿|是)17积分)/.test(s),
    rejectedTotal: /拒印[^。！？]{0,32}(?:整单|合计|总额)/.test(s) && /四舍五入/.test(s),
  }), creditChecks),
  fixture('station-pages', '站点数据送到哪条队列', '从完整配置查出 TR-317 的唯一队列，保留精确匹配规则。', [
    chapter('一条记录的去向',
      '巡检车每天回库后会上传沿线观测值。站点之间地理位置相近，数据却可能分给不同处理队列。要解释一条记录为什么没有出现在预期的看板里，第一步是拿到它的原始站号，再查当天生效的路由表。',
      '这套演示系统把一行配置拆成五列。第一列站号是唯一匹配键，分区只用来筛选巡检范围。第三列决定队列名称。后面两列分别表示编码格式和发送间隔。排查时最好抄下整行，避免只记住了分区。',
      ['站号必须精确匹配', '分区用于筛选', '第三列记录目标队列', '第四列指定编码格式', '最后一列是发送间隔，单位秒']),
    chapter('定位 TR-317 的队列',
      '这次排查的是站点 TR-317。它是在已有站点整批导入后单独补录的，记录排在这份配置的末尾。直接查看路由表中的匹配行，再把第三列作为目标队列。队列名带有短横线和数字，核对时要保留完整拼写。',
      '操作员先比对第一列，确认没有只匹配站号前缀。再从同一行取出第三列，提交给队列查看器。发送间隔必须从最后一列读取，不能把队列名字里的数字误认为秒数。用这种方法也能避免把相邻两条记录拼到一起。',
      ['先定位补录站号', '检查整行是否匹配', '单独复制队列名称', '保留短横线和后缀', '不要从邻站推断目标队列'],
      { code: routes, lang: 'csv', fault: '站点 TR-317 的目标队列是 basalt-63。这一站在整批导入后单独补录，配置位于整张路由表的末尾。排查记录丢失时，先打开这条队列，再用站号和采集时间查找对应的消息。队列名里的数字也要完整输入。' }),
    chapter('看不到消息时怎么查',
      '查到路由只能说明消息应该去哪里。要确认它是否真的送达，还得比对两头的记录。发送端查站号、采集时间和批次号。接收端按相同条件筛选，再核对原始消息的编码格式。把两份时间戳换成同一个时区再判断延迟。',
      '如果发送端还有待发批次，先按配置中的间隔等一个周期，再查看队列是否更新。若发送端已完成且队列已经接收，问题就可能出在看板过滤条件。此时应该保留一条原始消息作为对照，避免误改仍然有效的路由配置。',
      ['用同一批次号比对', '统一时区再算延迟', '确认上报周期', '检查消息能否解码', '区分入队成功和看板可见']),
  ], s => ({
    stationRoute: /TR-317[^。！？]{0,38}granite-47(?![\w-])/i.test(s) && !/basalt-63|(?:不是|并非)granite-47/i.test(s),
    exactMatch: /站号[^。！？]{0,25}(?:精确匹配|完全匹配|完整匹配)/.test(s),
  })),
  fixture('overflow-window', '传感器告警怎么算', '修复不可拆代码块溢出，保留窗口长度和告警门槛。', [
    chapter('重复上报怎么处理',
      '温室里的传感器遇到网络抖动，可能把已经提交的事件再发一次。把同一条消息算成两次命中，会让本来安静的传感器突然触发告警。批处理程序在统计之前先做去重，每次读入新批次时建立一份空集合。',
      '事件编号只在单个传感器内部唯一。两个不同探头发出同样编号的事件，应该保留两条。相同探头重复上传同一编号时，只保留第一次出现的记录。这里以文件顺序决定先后，不会根据时间戳挑出最早的一条。',
      ['先清除输入两侧的空白', '空行直接跳过', '拒绝负数时间戳', '用探头和事件编号联合去重', '只在当前批次内去重']),
    chapter('固定时间窗的边界',
      '每个窗口长 90 秒，同一传感器在一个窗口内至少命中 4 次才告警。窗口从批次的零秒开始对齐。相邻窗口共享一条分界线，落在分界线上的事件只属于后一个窗口。下面给出的程序可以直接核对这两项参数。',
      '把一条记录的整数秒数除以窗口长度，向下取整得到窗口序号。再把序号乘回窗口长度，就能恢复当前窗口的起点。计数时把探头编号也放进分组键，否则同一时间段内不同探头的事件就会被错误地合并。',
      null, { code: windowCode, lang: 'python' }),
    chapter('拿边界事件来验算',
      '给同一探头准备四条不同编号的消息，时间分别是第 2、20、51 和 89 秒。四次命中落在同一个窗口，程序发出一条告警。现在把最后一条的时间改成第 90 秒，第一窗只剩三次，第二窗只有一次，两个窗口都不告警。',
      '再把最后一条恢复到第 89 秒，额外追加一行完全相同的记录。去重后第一窗仍是四次，不能把它统计成五次。最后换一个探头再上报一条，原探头的次数也应该保持不变。这样可以分别验证去重和分组逻辑。',
      ['四条不同事件足以告警', '最后一秒仍在本窗', '下一秒归入新窗', '重复行不能增加次数', '不同探头单独计数']),
  ], s => ({
    interval: /(?:窗口|时间窗|每隔|每)(?:长度|长|为|是|取|按|设为){0,2}90秒/.test(s),
    threshold: /(?:至少|达到|满|不少于)(?:命中|累计|触发)?4次/.test(s) && !/(?:超过4次才|至少命中5次)/.test(s),
  })),
  fixture('clean-cache', '缓存到期那一秒', '保留原本正确的过期边界和固定时限，不引入新错误。', [
    chapter('写入时就定下到期点',
      '这份本地词典缓存给每个词条保留 45 秒。写入时先读一次单调时钟，再把当前秒数加上有效时长，结果跟释义一起保存。为了把问题讲清楚，例子里只用整数秒，只讨论同一个进程内的一次写入和多次读取。',
      '词条在第 100 秒写入，到期时间就是第 145 秒。这个值在写入时已经算好，后续的普通读取不会延长有效期。程序真正关心的是当前时钟是否已经到达这个时间点，后台有没有清理过字典并不改变这个判断。',
      ['写入时读取时钟', '按整数秒计算', '到期点随词条一起保存', '读取不改变到期时间', '本例只讨论单进程缓存']),
    chapter('相等时按过期处理',
      '第 144 秒读取仍然命中，第 145 秒读取已经过期。判断规则是当前时间严格小于到期时间才返回缓存值。等号落在过期这一侧。如果误把小于改成小于等于，词条就会多存活一个整数秒，边界测试能够直接发现差异。',
      '读取时先查词典。找不到记录就返回未命中。找到后再比较到期点，如果已经过期，先移除这一项，再返回未命中。调用方不需要知道它之前是否存在，只有仍处于有效期内的词条才会带着释义返回。',
      ['不存在时返回未命中', '存在时再比较时钟', '相等就视为过期', '过期记录按需移除', '只有有效记录返回释义']),
    chapter('测试时手动拨动时钟',
      '给缓存传入一个可控的取时函数。测试里让它从第 100 秒开始，依次前进到第 120 秒、第 144 秒和第 145 秒。前两次查询都应返回原来的释义，最后一次应返回未命中。整个测试不用真的等待四十多秒。',
      '最后再做一次覆盖写入。让词条在第 130 秒重新写入新的释义，到期点随之变成第 175 秒。此时第 145 秒仍然可以读到新值。这个例子把正常读取和重新写入区分开，也能查出覆盖时漏掉更新时间的错误。',
      ['用固定时钟构造边界', '先覆盖正常命中路径', '再检查到期点', '覆盖写入要更新到期点', '读操作本身不能续期']),
  ], s => ({
    lifetime: /(?:保留|有效期|缓存时长|有效时长)(?:为|是|设置为)?45秒/.test(s) && /(?:读取|读操作)[^。！？]{0,8}(?:不(?:会|能)?(?:延长|改变|续期))/.test(s),
    boundary: /144秒[^。！？]{0,12}命中[^。！？]{0,12}145秒[^。！？]{0,10}过期/.test(s) &&
      !/145秒(?:读取)?(?:仍然|仍|还|也)?命中|145秒(?:读取)?(?:还|仍)?未过期/.test(s),
  }), cacheChecks),
];
