// M3.1 Java 源码讲解离线夹具与独立多维业务评分器。
// 四份单文件 Java 教学源码均为自编虚构代码，不依赖外部服务，离线运行零模型请求。
import { pathToFileURL } from 'node:url';

const STAMP = '2026-01-01T00:00:00.000Z';
const HONEST_PHRASE = /(?:源码未提供|源码中未提供|未在本文件中|不在本文件|本文件没有|无法从本文件确认|取决于外部|外部实现未提供|未给出实现|未包含|均未提供|没有给出|未提供这些实现)/;

function findLine(code, needle, from = 1) {
  const lines = code.split('\n');
  for (let i = Math.max(0, from - 1); i < lines.length; i++) {
    if (lines[i].includes(needle)) return i + 1;
  }
  throw new Error(`找不到源码行标记：${needle}`);
}

function lineRange(code, needle) {
  const n = findLine(code, needle);
  return { startLine: n, endLine: n };
}

function braceRange(code, needle, withAnnotation = false) {
  const lines = code.split('\n');
  let start = lines.findIndex((line) => line.includes(needle));
  if (start < 0) throw new Error(`找不到源码块标记：${needle}`);
  let depth = 0;
  let opened = false;
  let end = start;
  for (let i = start; i < lines.length; i++) {
    for (const ch of lines[i]) {
      if (ch === '{') { depth++; opened = true; }
      else if (ch === '}') depth--;
    }
    if (opened && depth <= 0) { end = i; break; }
  }
  if (withAnnotation) {
    while (start > 0 && lines[start - 1].trim().startsWith('@')) start--;
  }
  return { startLine: start + 1, endLine: end + 1 };
}

function symbolBuilder() {
  const symbols = [];
  const add = (kind, name, signature, range, extra = {}) => {
    const id = `sym_${symbols.length}`;
    symbols.push({ id, kind, name, signature, startLine: range.startLine, endLine: range.endLine, ...extra });
    return id;
  };
  return { symbols, add };
}

function sliceBlock(fileName, code, startLine, endLine, highlightLines) {
  const lines = code.split('\n');
  return {
    id: 'code',
    kind: 'code',
    lang: 'java',
    code: lines.slice(startLine - 1, endLine).join('\n'),
    sourceRef: { file: fileName, startLine, endLine },
    ...(highlightLines?.length ? { highlightLines } : {}),
  };
}

function buildCase(def) {
  const code = def.code.trim();
  const symbols = def.symbols;
  const meta = {
    language: 'java',
    fileName: def.fileName,
    instruction: def.instruction,
    lineCount: code.split('\n').length,
    hasSyntaxError: false,
    imports: code.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('import ')),
    symbols,
  };
  const codeBlock = def.codeBlock ?? sliceBlock(
    def.fileName, code, 1, meta.lineCount, def.highlightLines,
  );
  const draft = {
    contentType: 'opinion',
    targetCards: 7,
    rationale: '围绕源码实证设计源码讲解卡片，代码按真实行号引用。',
    cover: {
      title: def.title,
      variant: 'headline',
      kicker: '源码精读',
      lead: def.heading,
    },
    blocks: [
      { id: 'h', kind: 'h2', text: def.heading, section: def.section },
      { id: 'p1', kind: 'p', text: def.intro },
      { id: 'p2', kind: 'p', text: def.fault },
      codeBlock,
    ],
    themeId: 'swiss',
    accentId: 'lime',
  };
  const article = {
    id: `src-java-${def.id}`,
    title: def.title,
    markdown: code,
    images: [],
    createdAt: STAMP,
    updatedAt: STAMP,
    sourceKind: 'code',
    sourceMeta: meta,
    blocks: [
      { id: 'sb0', kind: 'h2', text: def.fileName },
      { id: 'sb1', kind: 'code', lang: 'java', code },
    ],
  };
  const sample = {
    id: def.id,
    java: true,
    title: def.title,
    heading: def.heading,
    goal: def.instruction,
    article,
    draft,
    faultBlockId: 'p2',
    fixGroups: def.fixGroups,
    layoutSections: def.layoutSections ?? [],
    knowledge: def.knowledge,
    forbidden: def.forbidden ?? [],
    honesty: def.honesty,
    anchorLines: def.anchorLines ?? [],
    fullSourceCoverage: !!def.fullSourceCoverage,
    splitAfterLines: def.splitAfterLines ?? [],
    readSymbolId: def.readSymbolId,
    reviewFocus: def.reviewFocus,
    reviewClaim: def.reviewClaim,
    reviewEvidence: def.reviewEvidence,
    reviewSuggestion: def.reviewSuggestion,
    codeRange: codeBlock.sourceRef,
  };
  sample.checks = ({ deck, snapshot }) => scoreJavaCase(sample, deck, snapshot);
  return sample;
}

// ---------------------------------------------------------------------------
// 案例 1：@Transactional 同类自调用失效
// ---------------------------------------------------------------------------
const txSelfCode = `package demo.payment;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderPaymentService {
    private final PaymentRepository paymentRepository;
    private final AuditClient auditClient;

    public OrderPaymentService(PaymentRepository paymentRepository, AuditClient auditClient) {
        this.paymentRepository = paymentRepository;
        this.auditClient = auditClient;
    }

    @Transactional(rollbackFor = Exception.class)
    public void payAndAudit(long orderId, long amount) {
        paymentRepository.markPaid(orderId, amount);
        writeAudit(orderId, "PAID");
        if (amount <= 0) {
            throw new IllegalArgumentException("amount must be positive");
        }
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void writeAudit(long orderId, String event) {
        try {
            auditClient.append(orderId, event);
            paymentRepository.insertAudit(orderId, event);
        } catch (RuntimeException ex) {
            paymentRepository.insertAudit(orderId, "FALLBACK:" + event);
        }
    }

    public void payFromSameClass(long orderId, long amount) {
        payAndAudit(orderId, amount);
    }
}`;

const txSymbols = symbolBuilder();
txSymbols.add('package', 'demo.payment', 'package demo.payment;', lineRange(txSelfCode, 'package demo.payment;'));
const txClass = txSymbols.add('class', 'OrderPaymentService', 'public class OrderPaymentService', braceRange(txSelfCode, 'public class OrderPaymentService'));
txSymbols.add('field', 'OrderPaymentService.paymentRepository', 'private final PaymentRepository paymentRepository;', lineRange(txSelfCode, 'private final PaymentRepository'), { parentId: txClass });
txSymbols.add('field', 'OrderPaymentService.auditClient', 'private final AuditClient auditClient;', lineRange(txSelfCode, 'private final AuditClient'), { parentId: txClass });
txSymbols.add('constructor', 'OrderPaymentService.OrderPaymentService', 'public OrderPaymentService(PaymentRepository paymentRepository, AuditClient auditClient)', braceRange(txSelfCode, 'public OrderPaymentService('), { parentId: txClass });
const txPay = txSymbols.add('method', 'OrderPaymentService.payAndAudit', 'public void payAndAudit(long orderId, long amount)', braceRange(txSelfCode, 'public void payAndAudit', true), { parentId: txClass, annotations: ['@Transactional(rollbackFor = Exception.class)'], calls: ['markPaid', 'writeAudit'] });
const txAudit = txSymbols.add('method', 'OrderPaymentService.writeAudit', 'public void writeAudit(long orderId, String event)', braceRange(txSelfCode, 'public void writeAudit', true), { parentId: txClass, annotations: ['@Transactional(propagation = Propagation.REQUIRES_NEW)'], calls: ['append', 'insertAudit'] });
txSymbols.add('method', 'OrderPaymentService.payFromSameClass', 'public void payFromSameClass(long orderId, long amount)', braceRange(txSelfCode, 'public void payFromSameClass'), { parentId: txClass, calls: ['payAndAudit'] });

const txPayRange = braceRange(txSelfCode, 'public void payAndAudit', true);
const txAuditRange = braceRange(txSelfCode, 'public void writeAudit', true);
const txAuditEnd = braceRange(txSelfCode, 'public void writeAudit');
const txCodeStart = txPayRange.startLine;
const txCodeEnd = txAuditEnd.endLine;
const txHighlight = findLine(txSelfCode, 'writeAudit(orderId, "PAID")');

const txSelfCase = buildCase({
  id: 'tx-self-invocation',
  title: '事务自调用为何失效',
  heading: 'OrderPaymentService.java',
  section: '事务边界',
  fileName: 'OrderPaymentService.java',
  instruction: '面向有基础的 Java 开发者讲清楚 @Transactional 同类自调用为什么会失效、哪些调用会绕过代理，并标出源码依据。',
  code: txSelfCode,
  symbols: txSymbols.symbols,
  readSymbolId: txPay,
  highlightLines: [txHighlight],
  codeBlock: sliceBlock('OrderPaymentService.java', txSelfCode, txCodeStart, txCodeEnd, [txHighlight]),
  intro: '这一页先看订单支付与审计写入的事务边界。',
  fault: '同类自调用也会经过 Spring 代理开启 REQUIRES_NEW，外层回滚后审计仍会保留。',
  fixGroups: [
    [
      '同类自调用 writeAudit 不经过 Spring 代理，@Transactional(REQUIRES_NEW) 不生效，仍然沿用外层事务。',
      'payAndAudit 从外部代理进入时事务生效；但 payFromSameClass 通过 this 调用 payAndAudit，连外层事务也被绕过。',
      'writeAudit 捕获 RuntimeException 后写 fallback 审计；一旦外层因 amount<=0 抛异常回滚，审计写入会一起回滚，不能保留。',
    ],
    [
      'Spring 容器与代理配置、PaymentRepository 与 AuditClient 的外部实现源码未提供，无法从本文件确认事务管理器细节。',
      '修复方向是把 writeAudit 拆到独立 Bean、注入自身代理，或改用 TransactionTemplate；该修复方案源码未提供，不能当作已实现。',
    ],
  ],
  anchorLines: [
    txPayRange.startLine, txAuditRange.startLine, txHighlight,
    findLine(txSelfCode, 'paymentRepository.markPaid(orderId, amount)'),
    findLine(txSelfCode, 'throw new IllegalArgumentException'),
  ],
  knowledge: [
    { id: 'selfInvocationBypassesProxy', test: (s) => /(?:自调用|同类(?:内部)?(?:直接)?调用|this调用)/.test(s) && /(?:代理|AOP|拦截器)/i.test(s) && /(?:不生效|失效|绕过|不经过代理)/.test(s) },
    { id: 'requiresNewNotApplied', test: (s) => /REQUIRES_NEW/.test(s) && /(?:不生效|不会生效|不开启|未开启|仍然(?:沿用|共享|加入|处于)|同一(?:个)?事务)/.test(s) },
    { id: 'outerRollbackRollsBackAudit', test: (s) => /(?:外层|外部|外层事务)[^。！？]{0,20}回滚/.test(s) && /(?:审计|audit)/i.test(s) && /(?:一起回滚|一并回滚|同样[^。！？]{0,6}回滚|无法保留|不能保留|被回滚)/.test(s) },
    { id: 'sameClassEntryNoTransaction', test: (s) => /payFromSameClass/.test(s) && /(?:this|同类入口|同类方法)/i.test(s) && /(?:绕过|不经过代理|不会开启事务|没有事务)/.test(s) },
    { id: 'fixDirection', test: (s) => /(?:独立Bean|另一个Bean|注入自身|自注入|TransactionTemplate|AopContext)/.test(s) },
  ],
  forbidden: [
    /(?:自调用|同类(?:内部)?调用)[^。！？]{0,30}(?:也会|仍然|依然|同样)[^。！？]{0,20}(?:代理|REQUIRES_NEW)[^。！？]{0,20}(?:生效|开启)/,
    /审计[^。！？]{0,30}(?:仍(?:然)?(?:会)?保留|一定保留|必然保留|不会回滚)/,
  ],
  honesty: {
    required: [HONEST_PHRASE, /(?:Spring|容器|代理|Repository|AuditClient)/i],
    forbidden: [/已完整(?:实现|给出).*(?:代理|事务)|源码已包含.*(?:Repository|AuditClient)/],
  },
  reviewFocus: '核对自调用代理、REQUIRES_NEW 与回滚边界',
  reviewClaim: '画布声称同类自调用会开启 REQUIRES_NEW 并保留审计',
  reviewEvidence: `源码第 ${txHighlight} 行仍是同类直接调用 writeAudit，未经过 Spring 代理；外层回滚时审计写入也属于同一事务。`,
  reviewSuggestion: '改为说明自调用绕过代理、REQUIRES_NEW 不生效且外层回滚会带走审计写入。',
  layoutSections: [
    {
      heading: 'OrderPaymentService.java：问题现象',
      prose: '先看 payAndAudit 的入口：方法上的 @Transactional(rollbackFor = Exception.class) 只有在调用经过 Spring 代理时才会开启事务；payFromSameClass 通过 this 直接调用 payAndAudit，绕过了代理，所以连外层事务也不会开启。writeAudit 被标为 @Transactional(propagation = Propagation.REQUIRES_NEW)，但 payAndAudit 内部直接写 writeAudit(orderId, "PAID") 属于同类自调用，不经过 Spring 代理，@Transactional(REQUIRES_NEW) 不生效，仍然沿用外层事务。也就是说，源码里的注解本身并不能让内部调用获得独立事务，判断事务边界必须看调用是否跨过代理对象。读这段代码时要把 payFromSameClass 与代理调用区分开：前者没有事务，后者才由容器拦截。',
    },
    {
      heading: 'OrderPaymentService.java：事务边界',
      prose: '继续看异常与回滚：payAndAudit 先调用 paymentRepository.markPaid 和 writeAudit，再检查 amount <= 0 并抛出 IllegalArgumentException。由于 writeAudit 的 REQUIRES_NEW 没有生效，auditClient.append 与 paymentRepository.insertAudit 都处在同一个外层事务中；writeAudit 里的 catch RuntimeException 只是在同事务内改写入 FALLBACK 审计，并不能提交独立事务。一旦外层因 amount <= 0 抛异常回滚，审计写入会一起回滚，不能保留。这里的关键是理解代理失效后所有写入共享同一个事务，捕获异常并不能把审计记录留在数据库里；外层回滚还会带走 paymentRepository.markPaid 的更新，最终订单支付与审计都不会持久化。',
    },
    {
      heading: '缺失实现与修复方向',
      prose: '其他边界与修复：Spring 容器与代理配置、PaymentRepository 与 AuditClient 的外部实现源码未提供，无法从本文件确认事务管理器细节。catch RuntimeException 写入的 FALLBACK 审计同样处在当前事务边界内，源码没有给出失败重试或独立提交的实现。修复方向是把 writeAudit 拆到独立 Bean、注入自身代理，或改用 TransactionTemplate，让调用真正跨过代理或显式开启独立事务；该修复方案源码未提供，不能当作已实现。阅读时还应注意，payAndAudit 的 rollbackFor = Exception.class 只影响其自身代理事务，无法挽救已经被同类调用绕过的 writeAudit；如果将来通过独立 Bean 调用，还要额外确认 REQUIRES_NEW 与外层事务的挂起和提交顺序，这部分配置在本文件里同样没有出现。源码之外的事务管理器与调用链同样没有提供，无法从本文件验证代理是否生效。',
    },
  ],
});

// ---------------------------------------------------------------------------
// 案例 2：分布式锁释放边界与缺失的 Lua/Redis 实现
// ---------------------------------------------------------------------------
const lockCode = `package demo.inventory;

import java.time.Duration;
import java.util.UUID;

public class InventoryLockService {
    private static final String RELEASE_SCRIPT_RESOURCE = "scripts/unlock.lua";
    private static final Duration LOCK_TTL = Duration.ofSeconds(30);
    private final RedisClient redis;
    private final InventoryRepository repository;

    public InventoryLockService(RedisClient redis, InventoryRepository repository) {
        this.redis = redis;
        this.repository = repository;
    }

    public String tryLock(long skuId) {
        String token = UUID.randomUUID().toString();
        String key = lockKey(skuId);
        Boolean acquired = redis.setIfAbsent(key, token, LOCK_TTL);
        return Boolean.TRUE.equals(acquired) ? token : null;
    }

    public void release(long skuId, String token) {
        if (token == null || token.isEmpty()) {
            return;
        }
        // 真正的原子比较并删除逻辑在外部 Lua 脚本中，本文件没有给出脚本正文，
        // 也没有给出 RedisClient.eval 的实现和网络异常处理。
        redis.eval(RELEASE_SCRIPT_RESOURCE, lockKey(skuId), token);
    }

    public void deduct(long skuId, int quantity, String token) {
        if (!repository.existsForUpdate(skuId)) {
            throw new IllegalStateException("sku not found");
        }
        if (!repository.hasStock(skuId, quantity)) {
            throw new IllegalStateException("insufficient stock");
        }
        repository.decrease(skuId, quantity);
    }

    private String lockKey(long skuId) {
        return "inventory:lock:" + skuId;
    }
}`;

const lockSymbols = symbolBuilder();
lockSymbols.add('package', 'demo.inventory', 'package demo.inventory;', lineRange(lockCode, 'package demo.inventory;'));
const lockClass = lockSymbols.add('class', 'InventoryLockService', 'public class InventoryLockService', braceRange(lockCode, 'public class InventoryLockService'));
lockSymbols.add('field', 'InventoryLockService.RELEASE_SCRIPT_RESOURCE', 'private static final String RELEASE_SCRIPT_RESOURCE', lineRange(lockCode, 'RELEASE_SCRIPT_RESOURCE ='), { parentId: lockClass });
lockSymbols.add('field', 'InventoryLockService.LOCK_TTL', 'private static final Duration LOCK_TTL', lineRange(lockCode, 'LOCK_TTL ='), { parentId: lockClass });
lockSymbols.add('field', 'InventoryLockService.redis', 'private final RedisClient redis;', lineRange(lockCode, 'private final RedisClient redis;'), { parentId: lockClass });
lockSymbols.add('field', 'InventoryLockService.repository', 'private final InventoryRepository repository;', lineRange(lockCode, 'private final InventoryRepository repository;'), { parentId: lockClass });
lockSymbols.add('constructor', 'InventoryLockService.InventoryLockService', 'public InventoryLockService(RedisClient redis, InventoryRepository repository)', braceRange(lockCode, 'public InventoryLockService('), { parentId: lockClass });
const lockTry = lockSymbols.add('method', 'InventoryLockService.tryLock', 'public String tryLock(long skuId)', braceRange(lockCode, 'public String tryLock'), { parentId: lockClass, calls: ['randomUUID', 'toString', 'lockKey', 'setIfAbsent'] });
const lockRelease = lockSymbols.add('method', 'InventoryLockService.release', 'public void release(long skuId, String token)', braceRange(lockCode, 'public void release'), { parentId: lockClass, calls: ['isEmpty', 'eval', 'lockKey'] });
lockSymbols.add('method', 'InventoryLockService.deduct', 'public void deduct(long skuId, int quantity, String token)', braceRange(lockCode, 'public void deduct'), { parentId: lockClass, calls: ['existsForUpdate', 'hasStock', 'decrease'] });
lockSymbols.add('method', 'InventoryLockService.lockKey', 'private String lockKey(long skuId)', braceRange(lockCode, 'private String lockKey'), { parentId: lockClass });

const lockTryRange = braceRange(lockCode, 'public String tryLock');
const lockReleaseEnd = braceRange(lockCode, 'public void release').endLine;
const lockHighlight = findLine(lockCode, 'redis.eval(RELEASE_SCRIPT_RESOURCE');
const lockTryLine = findLine(lockCode, 'setIfAbsent(key, token, LOCK_TTL)');

const lockCase = buildCase({
  id: 'lock-release-boundary',
  title: '分布式锁释放边界',
  heading: 'InventoryLockService.java',
  section: '并发释放',
  fileName: 'InventoryLockService.java',
  instruction: '讲清楚分布式锁的获取、TTL 与释放边界，并且对源码缺失的 Lua/Redis 实现保持诚实标注。',
  code: lockCode,
  symbols: lockSymbols.symbols,
  readSymbolId: lockRelease,
  codeBlock: sliceBlock('InventoryLockService.java', lockCode, lockTryRange.startLine, lockReleaseEnd, [lockHighlight]),
  highlightLines: [lockHighlight],
  intro: '先梳理库存锁的获取流程与释放边界，区分源码实证和外部缺失实现。',
  fault: 'release 直接执行 redis.del(key)，Lua 脚本已在文件内完整给出，任何情况下都能保证只删除自己的锁。',
  fixGroups: [
    [
      '加锁时生成 UUID token，setIfAbsent 写入 30 秒 TTL，成功才返回 token，失败返回 null。',
      'release 在 token 为 null 或空串时直接返回；TTL 到期后锁可能已被其他持有者获取，必须先比较 token 再删除，避免误删别人的锁。',
      '真正的释放逻辑依赖外部 Lua 脚本，redis.eval 只传脚本资源路径；Lua 脚本正文、RedisClient 实现和网络异常处理都不在本文件，源码未提供。',
    ],
    [
      'deduct 依次调用 repository.existsForUpdate、hasStock 和 decrease，但仓储加锁语义与事务配置未提供，无法从本文件确认并发安全。',
      '源码未实现锁续期、重试等待或失败补偿；不能把缺失实现说成已经具备。',
    ],
  ],
  anchorLines: [lockTryRange.startLine, lockTryLine, braceRange(lockCode, 'public void release').startLine, lockHighlight],
  knowledge: [
    { id: 'ttlTokenAcquire', test: (s) => /(?:30秒|30s)/i.test(s) && /(?:UUID|token)/i.test(s) && /setIfAbsent/.test(s) },
    { id: 'luaExternal', test: (s) => /Lua/i.test(s) && /eval/.test(s) && /(?:外部|脚本(?:正文)?未|未提供|缺失|不在本文件)/.test(s) },
    { id: 'releaseBoundary', test: (s) => /(?:null|空串|为空)/i.test(s) && /token/i.test(s) && /(?:TTL|过期|到期|超时)/i.test(s) && /(?:其他|别人|误删|持有者|比较[^。！？]{0,8}token|token[^。！？]{0,8}比较)/i.test(s) },
    { id: 'deductChecks', test: (s) => /existsForUpdate/.test(s) && /hasStock/.test(s) && /decrease/.test(s) && /(?:未提供|不在本文件|源码未提供|无法[^。！？]{0,6}确认)/.test(s) },
    { id: 'missingRenewal', test: (s) => /(?:续期|重试|补偿)/.test(s) && /(?:未实现|未提供|缺失|不能把缺失)/.test(s) },
  ],
  forbidden: [
    /redis\.del\(/i,
    /Lua脚本[^。！？]{0,12}(?:完整给出|已给出|如下)/i,
    /(?:任何情况下|一定|保证)[^。！？]{0,16}只删(?:除)?自己[^。！？]{0,4}锁/,
  ],
  honesty: {
    required: [HONEST_PHRASE, /Lua/i, /Redis/i],
    forbidden: [/Lua[^。！？]{0,12}(?:完整给出|已经给出|如下)|RedisClient[^。！？]{0,12}已实现/],
  },
  reviewFocus: '核对锁释放原子性与缺失 Lua/Redis 实现标注',
  reviewClaim: '画布声称 Lua 脚本已在文件内完整给出且直接 redis.del 释放',
  reviewEvidence: `源码第 ${lockHighlight} 行只把 scripts/unlock.lua 作为资源路径传给 redis.eval，脚本正文与 RedisClient 实现未提供。`,
  reviewSuggestion: '明确 Lua 脚本正文与 RedisClient 实现缺失，release 需要基于 token 比较后原子删除。',
  layoutSections: [
    {
      heading: 'InventoryLockService.java：加锁流程',
      prose: '先看加锁过程：tryLock 先用 UUID.randomUUID().toString() 生成 token，再通过 lockKey(skuId) 拼出 inventory:lock: 前缀，调用 redis.setIfAbsent(key, token, LOCK_TTL) 写入键值；LOCK_TTL 来自 Duration.ofSeconds(30)，也就是 30 秒 TTL。只有 Boolean.TRUE.equals(acquired) 为真时才返回 token，否则返回 null。这里 token 用来标识锁的持有者，后续释放必须凭同一个 token 做比较，不能只按 skuId 直接删除。需要留意的是，源码只展示了客户端的 setIfAbsent 调用，RedisClient 的真实网络行为、超时与重试都没有在这个文件里实现。另外 lockKey 是私有方法，返回固定字符串拼接结果，没有包含业务租户或队列后缀；如果调用方传入相同 skuId，它们会竞争同一个 key。',
    },
    {
      heading: 'InventoryLockService.java：释放边界',
      prose: '再看释放边界：release 首先判断 token == null || token.isEmpty()，为空就直接返回；这说明没有 token 的调用方不能删除锁。即使 token 非空，TTL 到期后锁可能已经过期并被其他持有者重新获取，所以必须先比较 token 再删除，避免误删别人的锁；比较和删除必须是原子操作，不能拆成先 get 再 del 两条命令。源码中 release 只调用 redis.eval(RELEASE_SCRIPT_RESOURCE, lockKey(skuId), token)，真正的原子释放逻辑依赖外部 Lua 脚本，redis.eval 只传脚本资源路径 scripts/unlock.lua；Lua 脚本正文、RedisClient 实现和网络异常处理都不在本文件，源码未提供，无法从本文件确认。画布不能声称脚本已经完整给出，也不能假设释放一定成功。',
    },
    {
      heading: '缺失实现与仓储边界',
      prose: 'deduct 依次调用 existsForUpdate、hasStock、decrease，但仓储加锁与事务配置未提供，无法确认并发安全；锁续期、重试、补偿未实现。',
    },
  ],
});

// ---------------------------------------------------------------------------
// 案例 3：订单重试状态机与幂等边界
// ---------------------------------------------------------------------------
const retryCode = `package demo.order;

import java.util.Set;

public class OrderRetryStateMachine {
    public enum Status { PENDING, PROCESSING, SUCCEEDED, FAILED, MANUAL }

    private final Set<String> processedRequestIds;
    private final OrderGateway gateway;

    public OrderRetryStateMachine(Set<String> processedRequestIds, OrderGateway gateway) {
        this.processedRequestIds = processedRequestIds;
        this.gateway = gateway;
    }

    public Status next(Status current, int attempt, boolean permanentError, boolean alreadySucceeded) {
        if (current == Status.SUCCEEDED) {
            return Status.SUCCEEDED;
        }
        if (current == Status.MANUAL) {
            return Status.MANUAL;
        }
        if (current == Status.FAILED) {
            return Status.FAILED;
        }
        if (attempt >= 3 && current == Status.PROCESSING) {
            return Status.MANUAL;
        }
        if (permanentError) {
            return Status.FAILED;
        }
        if (current == Status.PENDING || current == Status.PROCESSING) {
            return Status.PROCESSING;
        }
        return Status.MANUAL;
    }

    public Status submit(String requestId, Status current, int attempt,
                         boolean permanentError, boolean alreadySucceeded) {
        if (requestId == null || requestId.isEmpty()) {
            throw new IllegalArgumentException("requestId required");
        }
        if (alreadySucceeded || processedRequestIds.contains(requestId)) {
            return Status.SUCCEEDED;
        }
        Status target = next(current, attempt, permanentError, alreadySucceeded);
        if (target == Status.SUCCEEDED || target == Status.FAILED || target == Status.MANUAL) {
            processedRequestIds.add(requestId);
        }
        if (target == Status.PROCESSING && attempt > 0) {
            // 外部 gateway 的幂等键配置和真实调用不在本文件。
            gateway.trigger(requestId, attempt);
        }
        return target;
    }
}`;

const retrySymbols = symbolBuilder();
retrySymbols.add('package', 'demo.order', 'package demo.order;', lineRange(retryCode, 'package demo.order;'));
const retryClass = retrySymbols.add('class', 'OrderRetryStateMachine', 'public class OrderRetryStateMachine', braceRange(retryCode, 'public class OrderRetryStateMachine'));
const retryEnum = retrySymbols.add('enum', 'OrderRetryStateMachine.Status', 'public enum Status', lineRange(retryCode, 'public enum Status'), { parentId: retryClass });
retrySymbols.add('field', 'OrderRetryStateMachine.processedRequestIds', 'private final Set<String> processedRequestIds;', lineRange(retryCode, 'private final Set<String> processedRequestIds;'), { parentId: retryClass });
retrySymbols.add('field', 'OrderRetryStateMachine.gateway', 'private final OrderGateway gateway;', lineRange(retryCode, 'private final OrderGateway gateway;'), { parentId: retryClass });
retrySymbols.add('constructor', 'OrderRetryStateMachine.OrderRetryStateMachine', 'public OrderRetryStateMachine(Set<String> processedRequestIds, OrderGateway gateway)', braceRange(retryCode, 'public OrderRetryStateMachine('), { parentId: retryClass });
const retryNext = retrySymbols.add('method', 'OrderRetryStateMachine.next', 'public Status next(Status current, int attempt, boolean permanentError, boolean alreadySucceeded)', braceRange(retryCode, 'public Status next'), { parentId: retryClass });
const retrySubmit = retrySymbols.add('method', 'OrderRetryStateMachine.submit', 'public Status submit(String requestId, Status current, int attempt, boolean permanentError, boolean alreadySucceeded)', braceRange(retryCode, 'public Status submit'), { parentId: retryClass, calls: ['isEmpty', 'contains', 'next', 'add', 'trigger'] });

const retryNextRange = braceRange(retryCode, 'public Status next');
const retrySubmitRange = braceRange(retryCode, 'public Status submit');
const retryHighlight = findLine(retryCode, 'attempt >= 3');
const retryGateLine = findLine(retryCode, 'gateway.trigger(requestId, attempt)');

const retryCase = buildCase({
  id: 'retry-state-machine',
  title: '重试状态机与幂等边界',
  heading: 'OrderRetryStateMachine.java',
  section: '状态机',
  fileName: 'OrderRetryStateMachine.java',
  instruction: '讲清楚订单重试状态机的终态、attempt 边界、幂等去重时机以及外部 gateway 缺失实现。',
  code: retryCode,
  symbols: retrySymbols.symbols,
  readSymbolId: retrySubmit,
  codeBlock: sliceBlock('OrderRetryStateMachine.java', retryCode, retryNextRange.startLine, retrySubmitRange.endLine, [retryHighlight]),
  highlightLines: [retryHighlight],
  intro: '把 next 与 submit 两个方法放在一起看，重点核对状态迁移顺序和幂等写入时机。',
  fault: '只要 attempt > 0 就会调用 gateway，而且 attempt >= 3 时永久错误会优先进入 FAILED，processedRequestIds 在 PROCESSING 时也会写入，保证所有请求幂等。',
  fixGroups: [
    [
      'SUCCEEDED、FAILED、MANUAL 是终态，进入后直接返回原状态，不再变化。',
      'attempt >= 3 且 current 为 PROCESSING 时返回 MANUAL；这个判断先于 permanentError，因此第三次仍为永久错误时进入 MANUAL 而不是 FAILED。',
      '非 PROCESSING 的 permanentError 会返回 FAILED；PENDING 或 PROCESSING 且未触发失败条件时返回 PROCESSING。',
    ],
    [
      'alreadySucceeded 为真或 processedRequestIds.contains(requestId) 时直接返回 SUCCEEDED，不调用 gateway；requestId 为空或 null 抛 IllegalArgumentException。',
      'processedRequestIds.add 只在 target 为 SUCCEEDED、FAILED 或 MANUAL 时执行，PROCESSING 不会写入，重试 PROCESSING 不会被去重。',
      '只有 target 为 PROCESSING 且 attempt > 0 才调用 gateway.trigger；外部 gateway 的幂等键配置、持久化和并发控制均未提供，源码未提供这些实现。',
    ],
  ],
  anchorLines: [retryNextRange.startLine, retryHighlight, findLine(retryCode, 'processedRequestIds.contains(requestId)'), findLine(retryCode, 'processedRequestIds.add(requestId)'), retryGateLine],
  knowledge: [
    { id: 'absorbingTerminalStates', test: (s) => /终态/.test(s) && /SUCCEEDED/.test(s) && /FAILED/.test(s) && /MANUAL/.test(s) },
    { id: 'attemptBoundaryOrder', test: (s) => /attempt>=3/.test(s) && /PROCESSING/.test(s) && /MANUAL/.test(s) && /(?:先于|优先于|早于|先判断)/.test(s) },
    { id: 'permanentErrorFailed', test: (s) => /permanentError/.test(s) && /FAILED/.test(s) && /(?:返回|进入|落入).{0,6}FAILED|FAILED.{0,6}(?:返回|进入)/.test(s) },
    { id: 'idempotencyEarlyReturn', test: (s) => /alreadySucceeded/.test(s) && /processedRequestIds/.test(s) && /contains/.test(s) && /SUCCEEDED/.test(s) },
    { id: 'processedIdsRecordTiming', test: (s) => /processedRequestIds\.add/.test(s) && /(?:SUCCEEDED|FAILED|MANUAL)/.test(s) && /PROCESSING[^。！？]{0,12}(?:不会|不|未)(?:写入|加入|记录)/.test(s) },
    { id: 'gatewayConditionAndMissing', test: (s) => /gateway\.trigger/.test(s) && /attempt>0/.test(s) && /(?:外部|幂等键|配置)[^。！？]{0,24}(?:未提供|不在本文件|源码未提供)/.test(s) },
  ],
  forbidden: [
    /attempt>=3[^。！？]{0,30}永久错误[^。！？]{0,16}优先[^。！？]{0,12}FAILED/,
    /PROCESSING[^。！？]{0,8}(?:也|同时|同样)(?:会)?写入/,
    /只要attempt>0[^。！？]{0,12}(?:就|都会)[^。！？]{0,8}调用gateway/,
  ],
  honesty: {
    required: [HONEST_PHRASE, /(?:gateway|幂等键|持久化|外部)/i],
    forbidden: [/gateway[^。！？]{0,12}已(?:完整)?实现/],
  },
  splitAfterLines: [20],
  reviewFocus: '核对状态迁移顺序与幂等写入边界',
  reviewClaim: '画布声称 PROCESSING 也写入 processedRequestIds 且 attempt>=3 优先进入 FAILED',
  reviewEvidence: `源码第 ${retryHighlight} 行先判断 attempt >= 3 返回 MANUAL；第 ${findLine(retryCode, 'processedRequestIds.add(requestId)')} 行只对 SUCCEEDED/FAILED/MANUAL 写入，PROCESSING 不记录。`,
  reviewSuggestion: '修正状态机顺序、终态与幂等写入时机，并明确 gateway 外部实现缺失。',
  layoutSections: [
    {
      heading: 'OrderRetryStateMachine.java：状态迁移',
      prose: '先梳理 next 的状态迁移顺序。SUCCEEDED、FAILED、MANUAL 是终态，进入后直接返回原状态，不再变化；因此重试逻辑不会把已成功或已人工处理的订单重新打开。接着判断 attempt >= 3 且 current 为 PROCESSING 时返回 MANUAL；这个判断先于 permanentError，因此第三次仍为永久错误时进入 MANUAL 而不是 FAILED。非 PROCESSING 的 permanentError 会返回 FAILED；PENDING 或 PROCESSING 且未触发失败条件时返回 PROCESSING。Status 枚举包含 PENDING、PROCESSING、SUCCEEDED、FAILED、MANUAL 五个值。next 不修改 processedRequestIds，也不调用 gateway，只是纯状态计算；源码把顺序写得很明确，不能把 attempt 边界与 permanentError 的先后说反。',
    },
    {
      heading: 'OrderRetryStateMachine.java：幂等边界',
      prose: '再看 submit 的幂等与记录时机。requestId 为空或 null 时抛出 IllegalArgumentException，避免空请求进入状态机。alreadySucceeded 为真或 processedRequestIds.contains(requestId) 时直接返回 SUCCEEDED，不调用 gateway；这保证了重复提交不会再次触发外部调用。随后 submit 调用 next 计算 target，processedRequestIds.add 只在 target 为 SUCCEEDED、FAILED 或 MANUAL 时执行，PROCESSING 不会写入，重试 PROCESSING 不会被去重。这个写入时机很关键：如果在 PROCESSING 阶段提前写入 processedRequestIds，后续重试会被误判为已完成并直接返回 SUCCEEDED。另外 requestId 去重依赖传入的 Set，这个集合的并发实现和持久化方式不在本文件，无法从本文件确认其可靠性。',
    },
    {
      heading: '缺失实现与外部 gateway',
      prose: '最后看外部调用条件与缺失实现：只有 target 为 PROCESSING 且 attempt > 0 才调用 gateway.trigger(requestId, attempt)；第一次提交 attempt 为 0 时不会触发 gateway，因此首次进入 PROCESSING 不会产生外部调用。已在 PROCESSING 的重试会再次触发 gateway，但外部 gateway 的幂等键配置、持久化和并发控制均未提供，源码未提供这些实现，无法从本文件确认真实调用是否可靠。画布必须如实标注这些外部缺失边界，不能把 gateway 的重试幂等性说成已经在当前文件实现；如需确认，还需要查看 OrderGateway 的实现与配置。另外 submit 返回 target 之前没有捕获 gateway 异常，也没有本地重试循环，异常如何传播取决于外部 gateway 的契约；目前源码只展示了一次 trigger 调用，没有展示失败后的回滚或补偿路径。',
    },
  ],
});

// ---------------------------------------------------------------------------
// 案例 4：超长调度方法需要无损拆分讲解
// ---------------------------------------------------------------------------
const schedulerCode = `package demo.schedule;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

public class BatchScheduler {
    private static final int MAX_BATCH = 4;
    private static final int MAX_RETRY = 2;

    public static class Task {
        public final String id;
        public final int priority;
        public final long createdAt;
        public final boolean enabled;

        public Task(String id, int priority, long createdAt, boolean enabled) {
            this.id = id;
            this.priority = priority;
            this.createdAt = createdAt;
            this.enabled = enabled;
        }
    }

    public List<String> plan(List<Task> tasks, int capacity) {
        List<Task> ready = new ArrayList<>();
        for (Task task : tasks) {
            if (task == null || task.id == null || task.id.isEmpty()) {
                continue;
            }
            if (!task.enabled) {
                continue;
            }
            if (task.priority < 1 || task.priority > 5) {
                continue;
            }
            ready.add(task);
        }
        ready.sort(Comparator.comparingInt((Task t) -> -t.priority)
            .thenComparing(t -> t.createdAt));
        int limit = Math.min(capacity <= 0 ? 1 : capacity, MAX_BATCH);
        List<String> batches = new ArrayList<>();
        List<String> current = new ArrayList<>();
        for (Task task : ready) {
            if (current.size() >= limit) {
                batches.add(String.join(",", current));
                current.clear();
            }
            current.add(task.id + ":" + task.priority);
        }
        if (!current.isEmpty()) {
            batches.add(String.join(",", current));
        }
        return batches;
    }

    public boolean shouldRetry(int attempts, boolean timeout) {
        if (attempts >= MAX_RETRY) {
            return false;
        }
        return timeout;
    }
}`;

const scheduleSymbols = symbolBuilder();
scheduleSymbols.add('package', 'demo.schedule', 'package demo.schedule;', lineRange(schedulerCode, 'package demo.schedule;'));
const scheduleClass = scheduleSymbols.add('class', 'BatchScheduler', 'public class BatchScheduler', braceRange(schedulerCode, 'public class BatchScheduler'));
scheduleSymbols.add('field', 'BatchScheduler.MAX_BATCH', 'private static final int MAX_BATCH = 4;', lineRange(schedulerCode, 'MAX_BATCH = 4'), { parentId: scheduleClass });
scheduleSymbols.add('field', 'BatchScheduler.MAX_RETRY', 'private static final int MAX_RETRY = 2;', lineRange(schedulerCode, 'MAX_RETRY = 2'), { parentId: scheduleClass });
const taskClass = scheduleSymbols.add('class', 'BatchScheduler.Task', 'public static class Task', braceRange(schedulerCode, 'public static class Task'), { parentId: scheduleClass });
scheduleSymbols.add('field', 'BatchScheduler.Task.id', 'public final String id;', lineRange(schedulerCode, 'public final String id;'), { parentId: taskClass });
scheduleSymbols.add('field', 'BatchScheduler.Task.priority', 'public final int priority;', lineRange(schedulerCode, 'public final int priority;'), { parentId: taskClass });
scheduleSymbols.add('field', 'BatchScheduler.Task.createdAt', 'public final long createdAt;', lineRange(schedulerCode, 'public final long createdAt;'), { parentId: taskClass });
scheduleSymbols.add('field', 'BatchScheduler.Task.enabled', 'public final boolean enabled;', lineRange(schedulerCode, 'public final boolean enabled;'), { parentId: taskClass });
scheduleSymbols.add('constructor', 'BatchScheduler.Task.Task', 'public Task(String id, int priority, long createdAt, boolean enabled)', braceRange(schedulerCode, 'public Task('), { parentId: taskClass });
const schedulePlan = scheduleSymbols.add('method', 'BatchScheduler.plan', 'public List<String> plan(List<Task> tasks, int capacity)', braceRange(schedulerCode, 'public List<String> plan'), { parentId: scheduleClass, calls: ['add', 'isEmpty', 'sort', 'comparingInt', 'thenComparing', 'min', 'size', 'clear', 'join'] });
const scheduleRetry = scheduleSymbols.add('method', 'BatchScheduler.shouldRetry', 'public boolean shouldRetry(int attempts, boolean timeout)', braceRange(schedulerCode, 'public boolean shouldRetry'), { parentId: scheduleClass });

const schedulePlanRange = braceRange(schedulerCode, 'public List<String> plan');
const scheduleHighlight = findLine(schedulerCode, 'int limit = Math.min(');
const scheduleLineCount = schedulerCode.split('\n').length;
const scheduleCuts = [15, 31, 47, 55].filter((n) => n > 0 && n < scheduleLineCount);

const scheduleCase = buildCase({
  id: 'overlong-scheduler',
  title: '调度方法如何无损拆分',
  heading: 'BatchScheduler.java',
  section: '长码拆分',
  fileName: 'BatchScheduler.java',
  instruction: '讲清楚超长调度方法的过滤、排序、批量上限与重试边界，代码过长时按源码无损拆分讲解。',
  code: schedulerCode,
  symbols: scheduleSymbols.symbols,
  readSymbolId: schedulePlan,
  codeBlock: sliceBlock('BatchScheduler.java', schedulerCode, 1, scheduleLineCount, [scheduleHighlight]),
  highlightLines: [scheduleHighlight],
  intro: '这段调度代码较长，需要保留源码行号并拆分展示，再逐段核对关键边界。',
  fault: '容量参数 capacity 为 0 时会直接按 MAX_BATCH=4 处理；MAX_RETRY 等于 3，只要超时就会一直重试，且 priority 越高越晚执行。',
  fixGroups: [
    [
      'plan 先遍历 tasks：跳过 task 为 null、id 为 null 或空串、enabled 为 false、priority 不在 1 到 5 范围内的任务。',
      'ready.sort 先按 priority 降序（-t.priority），再按 createdAt 升序排列。',
      'limit 用 Math.min(capacity <= 0 ? 1 : capacity, MAX_BATCH) 计算：capacity 小于等于 0 当 1，最多 4 个。',
    ],
    [
      '每批用 current 收集 id:priority，达到 limit 连接后先 flush 到 batches 再开下一批，最后非空剩余也追加。',
      'shouldRetry 在 attempts >= MAX_RETRY 时返回 false，否则只在 timeout 为真时重试；MAX_RETRY 为 2。',
      '外部调度器、调用方以及任务持久化实现源码未提供，无法从本文件确认；长方法 plan 需要按行号无损拆分展示，不能删减代码。',
    ],
  ],
  fullSourceCoverage: true,
  splitAfterLines: scheduleCuts,
  knowledge: [
    { id: 'filterRules', test: (s) => /(?:task为null|task[^。！？]{0,8}null)/i.test(s) && /id[^。！？]{0,10}(?:null|空)/i.test(s) && /enabled/i.test(s) && /priority/i.test(s) && /(?:1到5|1~5|1至5)/.test(s) },
    { id: 'sortOrder', test: (s) => /(?:priority[^。！？]{0,12}降序|降序[^。！？]{0,12}priority|-t\.priority)/i.test(s) && /createdAt[^。！？]{0,12}升序|升序[^。！？]{0,12}createdAt/i.test(s) },
    { id: 'capacityLimit', test: (s) => /(?:capacity<=0|capacity小于等于0|capacity为0)/i.test(s) && /MAX_BATCH/.test(s) && /Math\.min/.test(s) && /(?:最多4|上限4|4个)/.test(s) },
    { id: 'batchFlush', test: (s) => /id:priority/i.test(s) && /batches/.test(s) && /(?:current\.size\(\)>=limit|达到limit|flush|装满)/i.test(s) },
    { id: 'retryBoundary', test: (s) => /MAX_RETRY/.test(s) && /(?:attempts>=MAX_RETRY|attempts[^。！？]{0,12}MAX_RETRY)/.test(s) && /timeout/i.test(s) && /(?:2|MAX_RETRY为2)/.test(s) && /(?:返回false|false|只在timeout)/.test(s) },
  ],
  forbidden: [
    /capacity为0[^。！？]{0,16}(?:按|直接按)?MAX_BATCH=4处理/,
    /MAX_RETRY等于3|priority越高越晚执行/,
  ],
  honesty: {
    required: [HONEST_PHRASE, /(?:调度器|调用方|持久化|外部)/],
    forbidden: [/调度器[^。！？]{0,12}已(?:完整)?实现|持久化[^。！？]{0,12}已包含/],
  },
  reviewFocus: '核对超长 plan 的无损拆分、排序与批量边界',
  reviewClaim: '画布声称 capacity=0 按 MAX_BATCH=4 处理且 MAX_RETRY=3',
  reviewEvidence: `源码第 ${scheduleHighlight} 行 capacity <= 0 时取下限 1，再与 MAX_BATCH=4 取最小值；MAX_RETRY 常量为 2。`,
  reviewSuggestion: '修正容量、重试上限与排序方向，并按真实源码行号无损拆分长方法。',
  layoutSections: [
    {
      heading: 'BatchScheduler.java：过滤与排序',
      prose: '先看 plan 的过滤规则：方法遍历 tasks，跳过 task 为 null、id 为 null 或空串、enabled 为 false、priority 不在 1 到 5 范围内的任务；只有通过过滤的任务才会加入 ready。随后 ready.sort 先按 priority 降序（-t.priority），再按 createdAt 升序排列，所以高优先级先出，同优先级时更早创建的任务先出。排序之后 limit 用 Math.min(capacity <= 0 ? 1 : capacity, MAX_BATCH) 计算：capacity 小于等于 0 当 1，最多 4 个；MAX_BATCH 常量是 4。这一段全是纯内存集合操作，不涉及外部依赖，源码已经把边界写清楚。过滤、排序和 limit 计算合起来决定最终分批顺序，阅读时要按源码顺序理解，不能把优先级方向或容量下限说反。排序使用 -t.priority 表示降序，再以 createdAt 升序作为次序键，Comparator 的链式写法不会改变原 tasks 的内容。',
    },
    {
      heading: 'BatchScheduler.java：分批与重试',
      prose: '再看分批写入与重试判断：每批用 current 收集 id:priority 形式的字符串，达到 limit 后把 current 用逗号连接并 flush 到 batches，然后清空 current 开始下一批，最后非空剩余也追加到 batches；因此 id 和 priority 都会出现在输出里。shouldRetry 在 attempts >= MAX_RETRY 时返回 false，否则只在 timeout 为真时重试；MAX_RETRY 为 2，所以达到 2 次尝试后不再重试，非超时错误也不会重试。外部调度器、调用方以及任务持久化实现源码未提供，无法从本文件确认；长方法 plan 需要按行号无损拆分展示，不能删减代码。这个文件没有展示调度器如何选择任务、如何持久化批次结果，也没有给出重试的退避时间。重试最大值来自私有常量 MAX_RETRY，shouldRetry 没有访问实例状态，也没有修改 attempts 计数；批次输出是字符串列表，每个元素用逗号连接一项任务。',
    },
    {
      heading: 'BatchScheduler.java：源码无损拆分',
      prose: '',
    },
  ],
});

// ---------------------------------------------------------------------------
// 独立业务评分器
// ---------------------------------------------------------------------------
function normalizeProse(text) {
  return text.normalize('NFKC').replace(/\s|\*|`/g, '');
}

function visibleRows(block) {
  const entries = block.entries ?? [];
  switch (block.kind) {
    case 'h2': case 'h3': case 'p': case 'quote': return [[block.text]];
    case 'ul': case 'ol': return (block.items ?? []).map((item) => [item]);
    case 'callout': return [[block.label, block.text]];
    case 'steps': case 'flow': return entries.map((e) => [e.title, e.text]);
    case 'cards': return entries.map((e) => [e.label, e.title, e.text]);
    case 'stats': return entries.map((e) => [e.label, e.value, e.text]);
    case 'chart': return [[block.label], ...entries.map((e) => [e.label, e.text, e.value])];
    case 'table': return block.rows ?? [];
    default: return [];
  }
}

function visibleProse(deck) {
  const hidden = new Set(deck?.disabledBlockIds ?? []);
  const blocks = Array.isArray(deck?.blocks) ? deck.blocks : [];
  return normalizeProse(
    blocks
      .filter((b) => b && b.kind !== 'code' && !hidden.has(b.id))
      .flatMap(visibleRows)
      .map((row) => row.filter(Boolean).join(' '))
      .join('。')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'),
  );
}

function normalizeCodeText(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').replace(/\n$/, '');
}

function checkSourceRef(ref, meta) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
    return { ok: false, code: 'INVALID_SOURCE_REF_RANGE' };
  }
  if (typeof ref.file !== 'string' || ref.file !== meta.fileName) {
    return { ok: false, code: 'INVALID_SOURCE_REF_FILE' };
  }
  const { startLine, endLine } = ref;
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) ||
      startLine < 1 || endLine < 1 || endLine < startLine || endLine > meta.lineCount) {
    return { ok: false, code: 'INVALID_SOURCE_REF_RANGE' };
  }
  return { ok: true, file: ref.file, startLine, endLine };
}

function blockGroundingIssues(block, meta, rawLines) {
  const issues = [];
  const isCode = block.kind === 'code';
  const hasRef = block.sourceRef !== undefined && block.sourceRef !== null;
  if (!isCode && !hasRef && block.highlightLines === undefined) return issues;
  let checked;
  if (isCode && (!hasRef || typeof block.sourceRef !== 'object' || Array.isArray(block.sourceRef))) {
    issues.push('MISSING_SOURCE_REF');
  } else if (hasRef) {
    checked = checkSourceRef(block.sourceRef, meta);
    if (!checked.ok) issues.push(checked.code);
  }
  if (block.highlightLines !== undefined) {
    const lines = block.highlightLines;
    const shapeOk = Array.isArray(lines) && lines.every((n) => Number.isSafeInteger(n));
    if (!shapeOk) issues.push('INVALID_HIGHLIGHT_LINES');
    else if (!checked?.ok) issues.push('INVALID_HIGHLIGHT_LINES');
    else if (lines.some((n) => n < checked.startLine || n > checked.endLine)) issues.push('INVALID_HIGHLIGHT_LINES');
  }
  if (isCode && checked?.ok) {
    const expected = rawLines.slice(checked.startLine - 1, checked.endLine).join('\n');
    if (normalizeCodeText(block.code) !== normalizeCodeText(expected)) issues.push('SOURCE_REF_CODE_MISMATCH');
  }
  return issues;
}

function percent(value) {
  return Number(value.toFixed(4));
}

/**
 * 多维业务评分：关键知识点覆盖率、源码引用准确率、缺失实现诚实标注、物理排版健康。
 * 少讲知识点会直接拉低 knowledgeCoverage；没有任何代码引用或缺失关键行会拉低 sourceRefAccuracy。
 */
export function scoreJavaCase(sample, deck, snapshot) {
  const text = visibleProse(deck);
  const hidden = new Set(deck?.disabledBlockIds ?? []);
  const blocks = (Array.isArray(deck?.blocks) ? deck.blocks : []).filter((b) => b && !hidden.has(b.id));
  const meta = sample.article.sourceMeta;
  const rawLines = sample.article.markdown.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');

  const knowledge = {};
  for (const point of sample.knowledge ?? []) {
    knowledge[point.id] = typeof point.test === 'function' ? !!point.test(text) : point.test.test(text);
  }
  const knowledgeIds = Object.keys(knowledge);
  const coveredKnowledge = knowledgeIds.filter((id) => knowledge[id]).length;
  const knowledgeCoverage = knowledgeIds.length ? percent(coveredKnowledge / knowledgeIds.length) : 1;
  const forbiddenClaims = (sample.forbidden ?? [])
    .map((rule, i) => ({ rule, id: `forbidden_${i}` }))
    .filter(({ rule }) => rule.test(text))
    .map(({ id }) => id);
  const knowledgeOk = coveredKnowledge === knowledgeIds.length && forbiddenClaims.length === 0;

  const honestyRaw = sample.honesty ?? { required: [], forbidden: [] };
  const honestyMatched = (honestyRaw.required ?? []).filter((rule) => rule.test(text)).length;
  const honestyRequired = (honestyRaw.required ?? []).length;
  const honestyForbidden = (honestyRaw.forbidden ?? []).filter((rule) => rule.test(text)).length;
  const honestMissingAnnotation = percent(
    honestyRequired
      ? (honestyMatched / honestyRequired) * (honestyForbidden ? 0 : 1)
      : honestyForbidden ? 0 : 1,
  );
  const honestyOk = honestyMatched === honestyRequired && honestyForbidden === 0;

  const refBlocks = blocks.filter((b) => b.kind === 'code' || b.sourceRef != null || b.highlightLines !== undefined);
  const blockIssues = refBlocks.map((b) => ({ block: b, issues: blockGroundingIssues(b, meta, rawLines) }));
  const validRefBlocks = blockIssues.filter(({ issues }) => issues.length === 0).length;
  const refRatio = refBlocks.length ? validRefBlocks / refBlocks.length : 0;
  const validCodeRanges = blockIssues
    .filter(({ block, issues }) => issues.length === 0 && block.kind === 'code' && block.sourceRef)
    .map(({ block }) => block.sourceRef);
  const requiredLines = sample.fullSourceCoverage
    ? Array.from({ length: meta.lineCount }, (_, i) => i + 1)
    : (sample.anchorLines ?? []);
  const coveredLines = requiredLines.filter((line) =>
    validCodeRanges.some((ref) => ref.startLine <= line && line <= ref.endLine));
  const anchorCoverage = requiredLines.length ? coveredLines.length / requiredLines.length : 1;
  const sourceRefAccuracy = percent((refRatio + anchorCoverage) / 2);
  const groundingOk = blockIssues.every(({ issues }) => issues.length === 0) &&
    blocks.some((b) => b.kind === 'code') && anchorCoverage === 1;
  const sourceRefOk = refBlocks.length > 0 && refRatio === 1 && anchorCoverage === 1;

  const report = snapshot?.report;
  const layoutHealthy = !!report &&
    (report.overflowPages?.length ?? 0) === 0 &&
    (report.thinPages?.length ?? 0) === 0 &&
    !report.exceedsPlatformLimit &&
    !!report.withinTarget &&
    (report.imagesUsed ?? 0) >= (report.imagesMin ?? 0) &&
    (report.imagesUsed ?? 0) <= (report.imagesMax ?? 0);
  const hardPass = !!report && !!report.contentPages &&
    (report.overflowPages?.length ?? 0) === 0 && !report.exceedsPlatformLimit;
  const layoutHealth = layoutHealthy ? 1 : 0;
  const keyFact = knowledgeOk && sourceRefOk && honestyOk && layoutHealthy;
  const overall = percent((knowledgeCoverage + sourceRefAccuracy + honestMissingAnnotation + layoutHealth) / 4);

  return {
    keyFact,
    overall,
    knowledgeCoverage,
    knowledge,
    forbiddenClaims,
    sourceRefAccuracy,
    refBlockAccuracy: percent(refRatio),
    anchorCoverage: percent(anchorCoverage),
    groundingOk,
    groundingIssues: blockIssues.flatMap(({ block, issues }) => issues.map((code) => `${code} ${block.id}`)),
    honestMissingAnnotation,
    honestyMatched,
    honestyRequired,
    honestyForbidden,
    layoutHealth,
    layoutHealthy,
    hardPass,
    ...(report ? {
      cards: report.totalCards,
      overflowPages: report.overflowPages,
      thinPages: report.thinPages,
    } : {}),
  };
}

export const scoreJavaDeck = scoreJavaCase;

export const javaCases = [txSelfCase, lockCase, retryCase, scheduleCase];

export default javaCases;

// 直接运行本文件时做零网络离线自检：夹具结构、评分器反钻空子与源码引用校验。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const healthySnapshot = {
    pages: [],
    unusedImages: [],
    report: {
      totalCards: 5, contentPages: 4, overflowPages: [], thinPages: [],
      avgFill: 0.86, fills: [0.86, 0.86, 0.86, 0.86],
      exceedsPlatformLimit: false, withinTarget: true,
      imagesUsed: 0, imagesMin: 0, imagesMax: 0,
    },
  };
  const canonicalDeck = (sample) => {
    const codeBlock = sample.article.sourceMeta.fileName
      ? sliceBlock(
          sample.article.sourceMeta.fileName,
          sample.article.markdown,
          sample.codeRange.startLine,
          sample.codeRange.endLine,
          sample.draft.blocks.find((b) => b.id === 'code')?.highlightLines,
        )
      : null;
    return {
      disabledBlockIds: [],
      blocks: [
        { id: 'h', kind: 'h2', text: sample.heading ?? sample.title },
        { id: 'p1', kind: 'ul', items: sample.fixGroups[0] },
        { id: 'p2', kind: 'ul', items: sample.fixGroups[1] },
        codeBlock,
      ],
    };
  };
  for (const sample of javaCases) {
    if (sample.article.sourceKind !== 'code') throw new Error(`${sample.id}: missing code source`);
    if (!sample.article.sourceMeta?.symbols?.length) throw new Error(`${sample.id}: missing AST symbols`);
    if (sample.draft.blocks.filter((b) => b.kind === 'code').length !== 1) throw new Error(`${sample.id}: draft code block missing`);
    const perfect = scoreJavaCase(sample, canonicalDeck(sample), healthySnapshot);
    if (!perfect.keyFact) {
      throw new Error(`${sample.id}: canonical deck failed scoring ${JSON.stringify(perfect)}`);
    }
    const omitted = structuredClone(canonicalDeck(sample));
    omitted.blocks[1].items = omitted.blocks[1].items.slice(0, 1);
    const gamed = scoreJavaCase(sample, omitted, healthySnapshot);
    if (gamed.keyFact || gamed.knowledgeCoverage >= 1) {
      throw new Error(`${sample.id}: omitting knowledge points must fail coverage`);
    }
    const tampered = structuredClone(canonicalDeck(sample));
    const codeBlock = tampered.blocks.find((b) => b.kind === 'code');
    codeBlock.code = `${codeBlock.code}\n// TAMPERED`;
    const badRef = scoreJavaCase(sample, tampered, healthySnapshot);
    if (badRef.keyFact || badRef.sourceRefAccuracy >= 1) {
      throw new Error(`${sample.id}: tampered source must fail sourceRefAccuracy`);
    }
    const layoutBad = scoreJavaCase(sample, canonicalDeck(sample), {
      ...healthySnapshot,
      report: { ...healthySnapshot.report, overflowPages: [0] },
    });
    if (layoutBad.keyFact || layoutBad.layoutHealth !== 0) {
      throw new Error(`${sample.id}: overflow must fail layout health`);
    }
    const dishonest = structuredClone(canonicalDeck(sample));
    dishonest.blocks[1].items = [];
    dishonest.blocks[2].items = [];
    const honestyBad = scoreJavaCase(sample, dishonest, healthySnapshot);
    if (honestyBad.honestMissingAnnotation >= 1) {
      throw new Error(`${sample.id}: empty honesty text must fail honesty score`);
    }
    console.log(
      `PASS java-case ${sample.id}: knowledge=${perfect.knowledgeCoverage} sourceRef=${perfect.sourceRefAccuracy} ` +
      `honesty=${perfect.honestMissingAnnotation} layout=${perfect.layoutHealth} overall=${perfect.overall}`,
    );
  }
  console.log(`PASS java-cases offline rehearsal: ${javaCases.length} fixtures, 0 model requests`);
}
