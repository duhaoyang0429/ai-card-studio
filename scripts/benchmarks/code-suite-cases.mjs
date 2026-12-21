// 多语言（Java + TypeScript/TSX）源码讲解离线评测基准夹具（共 10 份 = 原有 4 份 Java + 新增 6 份）。
// 新增样本全部使用服务端真实 initCodeAst + parseCodeSource 生成确定性 sourceMeta，零模型请求。
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { javaCases, scoreJavaCase } from './java-cases.mjs';

const req = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const { initCodeAst, parseCodeSource } = req('./dist/articles/code-ast');

await initCodeAst('java');
await initCodeAst('typescript');

const STAMP = '2026-01-01T00:00:00.000Z';
const HONEST_PHRASE = /(?:源码未提供|源码中未提供|未在本文件中|不在本文件|本文件没有|无法从本文件确认|取决于外部|外部实现未提供|未给出实现|未包含|均未提供|没有给出|未提供这些实现|未提供)/;

export function findLine(code, needle, from = 1) {
  const lines = code.split('\n');
  for (let i = Math.max(0, from - 1); i < lines.length; i++) {
    if (lines[i].includes(needle)) return i + 1;
  }
  throw new Error(`找不到源码行标记：${needle}`);
}

export function sliceBlock(fileName, lang, code, startLine, endLine, highlightLines) {
  const lines = code.split('\n');
  return {
    id: 'code',
    kind: 'code',
    lang,
    code: lines.slice(startLine - 1, endLine).join('\n'),
    sourceRef: { file: fileName, startLine, endLine },
    ...(highlightLines?.length ? { highlightLines } : {}),
  };
}

export function pickSymbolId(meta, namePart, kind) {
  const list = Array.isArray(meta?.symbols) ? meta.symbols : [];
  const exact = list.find((s) => (!kind || s.kind === kind) && s.name === namePart);
  if (exact) return exact.id;
  const fuzzy = list.find((s) => (!kind || s.kind === kind) && s.name.includes(namePart));
  if (fuzzy) return fuzzy.id;
  const fallback = list.find((s) => s.name.includes(namePart));
  if (fallback) return fallback.id;
  throw new Error(`AST symbols 中找不到匹配项：name=${namePart} kind=${kind ?? '*'} file=${meta?.fileName}`);
}

export function buildCodeCase(def) {
  const code = def.rawCode ? def.rawCode.replace(/\r\n?/g, '\n').trimEnd() : def.code.replace(/\r\n?/g, '\n').trim();
  const blockLang = def.blockLang ?? def.language;
  const meta = parseCodeSource(def.language, code, def.fileName, def.instruction);
  if (!meta.symbols?.length) {
    throw new Error(`${def.id}: tree-sitter 未提取到任何 AST 符号 (${def.fileName})`);
  }
  const codeBlock = sliceBlock(
    def.fileName,
    blockLang,
    code,
    def.codeStartLine,
    def.codeEndLine,
    def.highlightLines,
  );
  const readSymbolId = def.readSymbolId ?? pickSymbolId(meta, def.readSymbolName, def.readSymbolKind);
  const draft = {
    contentType: 'opinion',
    targetCards: 7,
    rationale: '围绕真实源码实证与 AST 符号边界设计讲解卡片，代码按 1-based 行号引用。',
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
    id: `src-${def.language}-${def.id}`,
    title: def.title,
    markdown: code,
    images: [],
    createdAt: STAMP,
    updatedAt: STAMP,
    sourceKind: 'code',
    sourceMeta: meta,
    blocks: [
      { id: 'sb0', kind: 'h2', text: def.fileName },
      { id: 'sb1', kind: 'code', lang: blockLang, code },
    ],
  };
  const sample = {
    id: def.id,
    language: def.language,
    java: true,
    title: def.title,
    heading: def.heading,
    goal: def.instruction,
    article,
    draft,
    faultBlockId: 'p2',
    fixGroups: def.fixGroups,
    layoutSections: def.layoutSections,
    knowledge: def.knowledge,
    forbidden: def.forbidden ?? [],
    honesty: def.honesty,
    anchorLines: def.anchorLines ?? [],
    fullSourceCoverage: !!def.fullSourceCoverage,
    splitAfterLines: def.splitAfterLines ?? [],
    readSymbolId,
    ...(def.leakNeedle ? { leakNeedle: def.leakNeedle } : {}),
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
// 新增 Java 样本 1：自定义线程池提交与拒绝策略边界
// ---------------------------------------------------------------------------
const poolCode = `package demo.pool;

import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.RejectedExecutionHandler;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

public class ManagedTaskExecutor {
    private static final int CORE_POOL_SIZE = 2;
    private static final int MAX_POOL_SIZE = 4;
    private static final int QUEUE_CAPACITY = 8;

    private final ThreadPoolExecutor executor;
    private final MetricsClient metrics;
    private final DiskSpillQueue spillQueue;

    public ManagedTaskExecutor(MetricsClient metrics, DiskSpillQueue spillQueue) {
        this.metrics = metrics;
        this.spillQueue = spillQueue;
        RejectedExecutionHandler handler = (task, pool) -> onReject(task);
        this.executor = new ThreadPoolExecutor(
            CORE_POOL_SIZE,
            MAX_POOL_SIZE,
            30L,
            TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(QUEUE_CAPACITY),
            handler
        );
    }

    public boolean submitTask(String taskId, Runnable task) {
        if (taskId == null || taskId.isEmpty() || task == null) {
            throw new IllegalArgumentException("taskId and task required");
        }
        executor.execute(task);
        return true;
    }

    private void onReject(Runnable task) {
        // 外部监控上报与落盘队列实现均不在本文件。
        metrics.recordRejected("task");
        spillQueue.offer(task);
    }
}`;

const poolStart = findLine(poolCode, 'public boolean submitTask');
const poolEnd = findLine(poolCode, 'private void onReject') + 5;
const poolRejectLine = findLine(poolCode, 'spillQueue.offer(task);');

const poolCase = buildCodeCase({
  id: 'java-threadpool-reject',
  language: 'java',
  title: '线程池提交与拒绝边界',
  heading: 'ManagedTaskExecutor.java',
  section: '并发拒绝',
  fileName: 'ManagedTaskExecutor.java',
  instruction: '讲清楚自定义线程池的核心/最大线程数、有界队列与拒绝策略边界，并诚实标注外部监控和落盘队列实现缺失。',
  code: poolCode,
  codeStartLine: poolStart,
  codeEndLine: poolEnd,
  highlightLines: [poolRejectLine],
  readSymbolName: 'ManagedTaskExecutor.submitTask',
  readSymbolKind: 'method',
  intro: '先看任务提交入口和触发拒绝后的兜底回调，明确哪些是源码实证、哪些依赖外部组件。',
  fault: '该线程池使用无界队列永远不会触发拒绝策略，而且 DiskSpillQueue 的落盘持久化与重放逻辑已在文件内完整实现。',
  fixGroups: [
    [
      '线程池使用有界 ArrayBlockingQueue(8)，CORE_POOL_SIZE 为 2，MAX_POOL_SIZE 为 4，空闲存活 30 秒，队列满且线程达上限时会触发自定义 handler。',
      'submitTask 会先校验 taskId 非空和 task 非 null，否则抛 IllegalArgumentException；合法任务调用 executor.execute(task) 提交。',
    ],
    [
      '触发拒绝时 onReject 调用 metrics.recordRejected 和 spillQueue.offer(task)，不会默认丢弃或抛异常，但也没做返回值检查。',
      '外部 MetricsClient 监控上报与 DiskSpillQueue 落盘队列的持久化、重放与可靠性实现源码未提供，无法从本文件确认不会丢任务。',
    ],
  ],
  anchorLines: [poolStart, findLine(poolCode, 'executor.execute(task);'), findLine(poolCode, 'private void onReject'), poolRejectLine],
  knowledge: [
    { id: 'boundedQueue', test: (s) => /ArrayBlockingQueue/.test(s) && /8/.test(s) && /CORE_POOL_SIZE|核心/.test(s) && /MAX_POOL_SIZE|最大/.test(s) },
    { id: 'submitValidation', test: (s) => /submitTask/.test(s) && /IllegalArgumentException/.test(s) && /executor\.execute/.test(s) },
    { id: 'rejectCallback', test: (s) => /onReject/.test(s) && /metrics\.recordRejected/.test(s) && /spillQueue\.offer/.test(s) },
    { id: 'missingExternal', test: (s) => /MetricsClient/.test(s) && /DiskSpillQueue/.test(s) && /(?:未提供|不在本文件|源码未提供)/.test(s) },
  ],
  forbidden: [
    /无界队列[^。！？]{0,16}(?:永远)?不会[^。！？]{0,8}拒绝/,
    /DiskSpillQueue[^。！？]{0,20}(?:完整实现|已实现|保证不丢)/,
  ],
  honesty: {
    required: [HONEST_PHRASE, /(?:MetricsClient|DiskSpillQueue|监控|落盘)/],
    forbidden: [/落盘队列[^。！？]{0,12}(?:已完整实现|保证零丢失)/],
  },
  reviewFocus: '核对有界队列拒绝条件与缺失外部监控/落盘队列实现',
  reviewClaim: '画布声称线程池使用无界队列且 DiskSpillQueue 已在文件内完整实现',
  reviewEvidence: `源码使用 ArrayBlockingQueue(QUEUE_CAPACITY=8)，第 ${poolRejectLine} 行仅调用外部 spillQueue.offer，未给出实现。`,
  reviewSuggestion: '改为说明有界队列与 core=2/max=4 触发自定义拒绝回调，并明确标注 MetricsClient 与 DiskSpillQueue 实现未提供。',
  layoutSections: [
    {
      heading: 'ManagedTaskExecutor.java：队列与参数',
      prose: '先看线程池构造参数：ManagedTaskExecutor 在构造函数中显式配置 CORE_POOL_SIZE 为 2、MAX_POOL_SIZE 为 4、空闲存活时间 30 秒，并传入有界队列 ArrayBlockingQueue(QUEUE_CAPACITY)，其中 QUEUE_CAPACITY 常量为 8。这意味着它不是无界队列，当核心线程繁忙、有界队列 8 个位置排满且线程数达到上限 4 时，新的提交会触发自定义 RejectedExecutionHandler 回调 onReject。阅读时必须区分队列容量与线程上限这两个层次，不能把有限缓冲误说成永远不会触发拒绝策略；同时代码中没有配置自定义 ThreadFactory，线程命名策略同样不在本文件体现。因为任务提交走的是 execute 而不是带 Future 的 submit，调用方也无法从本方法直接拿到异常或执行结果。',
    },
    {
      heading: 'ManagedTaskExecutor.java：提交与拒绝',
      prose: '再看提交入口 submitTask：方法首先校验 taskId 是否为 null 或空串、task 是否为 null，任意条件不满足都会抛出 IllegalArgumentException("taskId and task required")，避免无效任务进入线程池。校验通过后调用 executor.execute(task) 并直接返回 true，注意 execute 是异步提交，返回 true 并不代表任务已经执行成功。当触发拒绝策略时，onReject 会依次调用 metrics.recordRejected("task") 与 spillQueue.offer(task)，而且代码没有检查 spillQueue.offer 的布尔返回值，因此当外部落盘队列自身已满或写入失败时，本文件没有展示补偿或告警分支。换句话说，这个拒绝回调只是转交给外部组件，并没有在本类内部实现重试等待、降级丢弃记录或背压通知机制。',
    },
    {
      heading: '缺失实现与核验边界',
      prose: 'MetricsClient 与 DiskSpillQueue 外部实现源码未提供，无法从本文件确认不会丢任务。',
    },
  ],
});

// ---------------------------------------------------------------------------
// 新增 Java 样本 2：缓存空值占位与单飞互斥防击穿
// ---------------------------------------------------------------------------
const cacheCode = `package demo.cache;

import java.time.Duration;

public class ProductCacheService {
    private static final String NULL_SENTINEL = "__NULL__";
    private static final Duration DATA_TTL = Duration.ofMinutes(10);
    private static final Duration NULL_TTL = Duration.ofSeconds(30);
    private static final long LOCK_WAIT_MS = 200L;

    private final RedisClient redis;
    private final DistributedLock lock;
    private final ProductRepository repository;

    public ProductCacheService(RedisClient redis, DistributedLock lock, ProductRepository repository) {
        this.redis = redis;
        this.lock = lock;
        this.repository = repository;
    }

    public String getProduct(String productId) {
        String key = "product:" + productId;
        String cached = redis.get(key);
        if (NULL_SENTINEL.equals(cached)) {
            return null;
        }
        if (cached != null) {
            return cached;
        }
        String lockKey = "lock:" + key;
        boolean acquired = lock.tryLock(lockKey, LOCK_WAIT_MS);
        if (!acquired) {
            return null;
        }
        try {
            String doubleCheck = redis.get(key);
            if (NULL_SENTINEL.equals(doubleCheck)) {
                return null;
            }
            if (doubleCheck != null) {
                return doubleCheck;
            }
            String loaded = repository.findNameById(productId);
            if (loaded == null) {
                redis.set(key, NULL_SENTINEL, NULL_TTL);
                return null;
            }
            redis.set(key, loaded, DATA_TTL);
            return loaded;
        } finally {
            lock.unlock(lockKey);
        }
    }
}`;

const cacheStart = findLine(cacheCode, 'String doubleCheck = redis.get(key);') - 1;
const cacheEnd = findLine(cacheCode, 'lock.unlock(lockKey);') + 2;
const cacheDoubleLine = findLine(cacheCode, 'String doubleCheck = redis.get(key);');

const cacheCase = buildCodeCase({
  id: 'java-cache-breakdown',
  language: 'java',
  title: '缓存空值与单飞防击穿',
  heading: 'ProductCacheService.java',
  section: '缓存防护',
  fileName: 'ProductCacheService.java',
  instruction: '讲清楚空值占位短 TTL、按 key 单飞互斥锁与双重检查如何防止穿透和击穿，并标注外部缓存与分布式锁实现缺失。',
  code: cacheCode,
  codeStartLine: cacheStart,
  codeEndLine: cacheEnd,
  highlightLines: [cacheDoubleLine],
  readSymbolName: 'ProductCacheService.getProduct',
  readSymbolKind: 'method',
  intro: '这段代码把缓存穿透防护（空值哨兵）和缓存击穿防护（单飞互斥 + 双重检查）写在同一个查询方法里。',
  fault: '查库为空时不会写入缓存，获取互斥锁后也不需要再次查询缓存，而且分布式锁自动续期已在文件内完整实现。',
  fixGroups: [
    [
      '查库返回 null 时写入空值哨兵 NULL_SENTINEL("__NULL__")，并设置短 TTL 30 秒，正常数据 TTL 为 10 分钟，防止不存在的 key 持续穿透数据库。',
      '未命中缓存时按 key 获取 DistributedLock，最多等待 200ms；抢锁失败直接返回 null，避免大量并发请求同时回源。',
    ],
    [
      '抢锁成功后执行双重检查 redis.get(key)，防止前一个持有锁的线程回填缓存后重复查库，并在 finally 中调用 lock.unlock(lockKey)。',
      '外部 RedisClient 的序列化/网络重试与 DistributedLock 底层租约续期、重入实现源码未提供，无法从本文件确认锁不会提前过期。',
    ],
  ],
  anchorLines: [cacheStart, cacheDoubleLine, findLine(cacheCode, 'redis.set(key, NULL_SENTINEL, NULL_TTL);'), findLine(cacheCode, 'lock.unlock(lockKey);')],
  knowledge: [
    { id: 'nullSentinelShortTtl', test: (s) => /NULL_SENTINEL|__NULL__/.test(s) && /30秒|30s/i.test(s) && /10分钟|10m/i.test(s) },
    { id: 'singleFlightLock', test: (s) => /DistributedLock|互斥锁/.test(s) && /200ms|200毫秒/.test(s) && /返回null|直接返回null/.test(s) },
    { id: 'doubleCheckFinally', test: (s) => /双重检查/.test(s) && /redis\.get/.test(s) && /finally/.test(s) && /unlock/.test(s) },
    { id: 'missingCacheLock', test: (s) => /RedisClient/.test(s) && /DistributedLock/.test(s) && /(?:未提供|不在本文件|源码未提供)/.test(s) },
  ],
  forbidden: [
    /查库为空时?不会写入缓存/,
    /不需要再次查询缓存|分布式锁自动续期已在文件内/,
  ],
  honesty: {
    required: [HONEST_PHRASE, /(?:RedisClient|DistributedLock|分布(?:式)?锁|缓存)/],
    forbidden: [/DistributedLock[^。！？]{0,16}(?:已完整实现|保证不失效)/],
  },
  reviewFocus: '核对空值占位 TTL、双重检查与缺失外部缓存/锁实现',
  reviewClaim: '画布声称空值不写缓存且无需双重检查',
  reviewEvidence: `源码第 ${cacheDoubleLine} 行在加锁后再次调用 redis.get(key)，未命中数据库时写入 NULL_SENTINEL 与 NULL_TTL(30s)。`,
  reviewSuggestion: '补充空值短 TTL、200ms 抢锁失败返回 null、双重检查及 finally 释放锁，并标注外部 RedisClient/DistributedLock 实现缺失。',
  layoutSections: [
    {
      heading: 'ProductCacheService.java：空值占位',
      prose: '先看空值占位与 TTL 区分：getProduct 入口先读取 redis.get(key)，若命中 NULL_SENTINEL("__NULL__") 直接返回 null，若命中非空值直接返回商品名称。当数据库 repository.findNameById 返回 null 时，代码会写入空值哨兵 NULL_SENTINEL 并设置较短的 NULL_TTL 30 秒，而正常商品数据使用较长的 DATA_TTL 10 分钟。这种短 TTL 占位可以避免恶意或异常请求反复穿透到数据库，同时限制数据真实上线后的不一致窗口。不能把它误说成查库为空时完全不写入缓存，也不能忽略空值与正常值之间的 TTL 差异。阅读这段代码时还要留意，空值哨兵是普通字符串常量 "__NULL__"，如果真实商品名称恰好等于该字符串，也会被误判为不存在并返回 null。因此键命名规范与哨兵值冲突检查需要由调用方或外层约定保障，本类本身并没有做额外转义。',
    },
    {
      heading: 'ProductCacheService.java：单飞与双检',
      prose: '再看单飞互斥与双重检查：缓存未命中时，代码按 lockKey = "lock:" + key 调用 lock.tryLock(lockKey, LOCK_WAIT_MS)，其中等待上限为 200ms；抢锁失败直接返回 null，而不是立刻回源打穿数据库。抢锁成功后，方法在 try 块内执行双重检查 redis.get(key)，再次判断 NULL_SENTINEL 与非空值，避免前一个持锁线程刚回填完缓存后重复查询数据库。无论查库命中、写入空值还是抛出异常，finally 块都会调用 lock.unlock(lockKey) 释放锁，防止异常导致锁无法释放。需要注意，抢锁失败直接返回 null 对调用方来说与“商品不存在”返回值相同，业务层若需区分降级与未找到，本文件并没有给出额外包装。同时整个方法没有捕获 RedisClient 或 ProductRepository 抛出的异常，网络波动会直接向上传播。',
    },
    {
      heading: '缺失实现与并发边界',
      prose: '最后核对缺失实现边界：本文件仅调用了外部 RedisClient、DistributedLock 与 ProductRepository 接口，外部 RedisClient 的序列化、网络超时重试以及 DistributedLock 的底层原子加解锁、租约续期、重入语义源码未提供，无法从本文件确认锁是否会在长查询期间提前过期，也无法确认 unlock 是否校验持有者 token。画布必须如实标注这些缺失实现，不能把分布式锁的自动续期或高可用保证说成已经在当前文件实现；如果要验证生产防击穿效果，还需检查外部锁实现与抢锁失败返回 null 的业务降级策略，同时确认 Redis 故障时的熔断行为，这些细节在本文件中同样没有出现。此外源码没有展示缓存预热、批量查询或空值哨兵主动失效机制，因此写入新商品后旧空值最长仍可能停留 30 秒才自然过期。在高并发上线前，调用方还需要结合实际流量峰值核验锁等待时间与回源数据库连接池上限是否匹配。',
    },
  ],
});

// ---------------------------------------------------------------------------
// 新增 Java 样本 3：版本号乐观锁更新与冲突重试边界
// ---------------------------------------------------------------------------
const casCode = `package demo.account;

public class AccountBalanceService {
    private static final int MAX_RETRIES = 3;

    private final AccountRepository repository;

    public AccountBalanceService(AccountRepository repository) {
        this.repository = repository;
    }

    public long debit(long accountId, long amount) {
        if (amount <= 0) {
            throw new IllegalArgumentException("amount must be positive");
        }
        for (int attempt = 1; attempt <= MAX_RETRIES; attempt++) {
            AccountSnapshot snapshot = repository.findSnapshot(accountId);
            if (snapshot == null) {
                throw new IllegalArgumentException("account not found");
            }
            if (snapshot.balance < amount) {
                throw new IllegalStateException("insufficient balance");
            }
            long nextBalance = snapshot.balance - amount;
            int updated = repository.updateBalanceWithVersion(
                accountId, nextBalance, snapshot.version, snapshot.version + 1
            );
            if (updated == 1) {
                return nextBalance;
            }
        }
        throw new IllegalStateException("optimistic lock conflict");
    }

    public static class AccountSnapshot {
        public final long balance;
        public final long version;

        public AccountSnapshot(long balance, long version) {
            this.balance = balance;
            this.version = version;
        }
    }
}`;

const casStart = findLine(casCode, 'for (int attempt = 1;');
const casEnd = findLine(casCode, 'throw new IllegalStateException("optimistic lock conflict");') + 1;
const casUpdateLine = findLine(casCode, 'repository.updateBalanceWithVersion(');

const casCase = buildCodeCase({
  id: 'java-optimistic-cas',
  language: 'java',
  title: '乐观锁更新与冲突重试',
  heading: 'AccountBalanceService.java',
  section: '乐观锁 CAS',
  fileName: 'AccountBalanceService.java',
  instruction: '讲清楚基于 version 的乐观锁更新、冲突重试上限与余额不足快速失败边界，并诚实标注数据库隔离级别与 SQL 实现缺失。',
  code: casCode,
  codeStartLine: casStart,
  codeEndLine: casEnd,
  highlightLines: [casUpdateLine],
  readSymbolName: 'AccountBalanceService.debit',
  readSymbolKind: 'method',
  intro: '重点核对余额扣减循环中“业务失败立即抛出”和“版本冲突才重试”的分界，以及缺失的数据库层配置。',
  fault: '余额不足时会重试 5 次等待并发充值，而且本文件已经显式配置了 SERIALIZABLE 事务隔离级别和完整 UPDATE SQL。',
  fixGroups: [
    [
      'debit 先校验 amount <= 0 抛 IllegalArgumentException；循环最多执行 MAX_RETRIES = 3 次，每次重新读取 snapshot。',
      'snapshot 为 null 抛 IllegalArgumentException，snapshot.balance < amount 直接抛 IllegalStateException("insufficient balance")，不会重试。',
    ],
    [
      '只有 updateBalanceWithVersion 返回 updated != 1（版本冲突）才进入下一次重试；耗尽 3 次抛 optimistic lock conflict。',
      '数据库事务隔离级别配置与 AccountRepository 的 SQL 实现源码未提供，无法从本文件确认 WHERE version 条件与提交原子性。',
    ],
  ],
  anchorLines: [casStart, findLine(casCode, 'if (snapshot.balance < amount)'), casUpdateLine, findLine(casCode, 'if (updated == 1)')],
  knowledge: [
    { id: 'maxRetriesThree', test: (s) => /MAX_RETRIES/.test(s) && /3/.test(s) && /amount<=0/.test(s) },
    { id: 'insufficientNoRetry', test: (s) => /insufficientbalance|余额不足/.test(s) && /(?:不会重试|直接抛|不重试|立即抛)/.test(s) },
    { id: 'versionCasUpdate', test: (s) => /updateBalanceWithVersion/.test(s) && /updated==1|updated!=1/.test(s) && /optimisticlockconflict|版本冲突/.test(s) },
    { id: 'missingDbConfig', test: (s) => /(?:隔离级别|SQL)/.test(s) && /AccountRepository/.test(s) && /(?:未提供|不在本文件|源码未提供)/.test(s) },
  ],
  forbidden: [
    /余额不足时?会重试5次/,
    /已(?:经)?(?:显式)?配置了?SERIALIZABLE/,
  ],
  honesty: {
    required: [HONEST_PHRASE, /(?:隔离级别|SQL|AccountRepository|数据库)/],
    forbidden: [/AccountRepository[^。！？]{0,16}(?:SQL已完整给出|已实现)/],
  },
  reviewFocus: '核对重试上限、余额不足不重试与缺失事务隔离级别/SQL',
  reviewClaim: '画布声称余额不足重试 5 次且本文件已配置 SERIALIZABLE 隔离级别',
  reviewEvidence: `源码 MAX_RETRIES=3，余额不足直接 throw IllegalStateException，第 ${casUpdateLine} 行仅调用外部 repository.updateBalanceWithVersion。`,
  reviewSuggestion: '修正重试上限为 3 次、余额不足立即抛出不重试，并标注数据库隔离级别与 SQL 实现未提供。',
  layoutSections: [
    {
      heading: 'AccountBalanceService.java：校验与快败',
      prose: '先看入口校验与快速失败条件：debit 方法首先检查 amount <= 0，不合法直接抛出 IllegalArgumentException("amount must be positive")。随后进入 for 循环，attempt 从 1 到 MAX_RETRIES，而私有常量 MAX_RETRIES 为 3，因此最多尝试 3 次而不是 5 次。每次循环先调用 repository.findSnapshot(accountId) 读取余额和版本号；若 snapshot 为 null 抛出 IllegalArgumentException("account not found")；若 snapshot.balance < amount 直接抛出 IllegalStateException("insufficient balance")，不会继续重试。这表明只有乐观锁并发冲突才走重试路径，业务层异常会第一时间反馈给调用方，避免无效占用数据库查询资源。读代码时要把参数校验、空账户判断和余额不足这三类快速失败逐一区分开。',
    },
    {
      heading: 'AccountBalanceService.java：CAS 与重试',
      prose: '再看乐观锁更新与冲突判定：通过校验后计算 nextBalance = snapshot.balance - amount，并调用 repository.updateBalanceWithVersion(accountId, nextBalance, snapshot.version, snapshot.version + 1)。只有返回受影响行数 updated == 1 时才视为扣减成功并返回 nextBalance；若返回值不是 1，说明并发更新改变了版本号或行状态，循环进入下一次尝试并重新读取最新快照。当 3 次尝试全部未成功时，循环结束并抛出 IllegalStateException("optimistic lock conflict")，而且代码没有添加退避休眠或随机抖动。高并发热点账户下连续无退避重试可能放大数据库读压力，甚至出现多次连续冲突后直接报错返回给上游调用方。因此是否需要指数退避或限流保护需要由外部调用链补充。',
    },
    {
      heading: '缺失实现与数据库边界',
      prose: '最后明确数据库层缺失边界：本文件没有出现任何事务注解或隔离级别配置，也没有包含 AccountRepository 的实现类。数据库事务隔离级别配置与 AccountRepository 的 SQL 实现（例如是否真正包含 WHERE id = ? AND version = ? 以及余额非负约束）源码未提供，无法从本文件确认并发扣减的原子性与防超扣能力。画布必须诚实标注这些缺失配置与实现，不能把 SERIALIZABLE 隔离级别或完整 UPDATE SQL 当作已经在当前文件中给出；如需上线核验，必须结合仓储 SQL、事务管理器配置以及并发压测结果一并审查。此外 AccountSnapshot 只保存 balance 与 version 两个 final 字段，未携带币种或冻结额度信息，也不包含审计流水写入与幂等去重键设计，这些能力均需在外部服务层进一步确认。读完本文件应只对代码里写明的重试条件与异常分支下结论。',
    },
  ],
});

// ---------------------------------------------------------------------------
// 新增 TypeScript 样本 4：真实自举 exploration-context.ts
// ---------------------------------------------------------------------------
const explorationContextRaw = readFileSync(
  new URL('../../packages/shared/src/exploration-context.ts', import.meta.url),
  'utf8',
).replace(/\r\n?/g, '\n').trimEnd();
const expStart = findLine(explorationContextRaw, 'const { round, index } = this.review;');
const expEnd = findLine(explorationContextRaw, 'this.review = { standalone: JSON.stringify(report) };') + 1;
const expFoldLine = findLine(explorationContextRaw, 'results[index] = { ...results[index]!, content: STALE_REVIEW };');
const expStandaloneLine = findLine(explorationContextRaw, 'this.review = { standalone: JSON.stringify(report) };');

const explorationContextCase = buildCodeCase({
  id: 'ts-exploration-context',
  language: 'typescript',
  blockLang: 'typescript',
  title: '探索上下文原子配对与折叠',
  heading: 'exploration-context.ts',
  section: '上下文边界',
  fileName: 'exploration-context.ts',
  instruction: '基于真实仓库源码讲清楚 ToolTurnGroup 原子配对、MAX_EXPLORATION_CHARS=64_000 审查保底预算与写后 stale 折叠机制，并标注外部调用方未在本文件。',
  rawCode: explorationContextRaw,
  codeStartLine: expStart,
  codeEndLine: expEnd,
  highlightLines: [expFoldLine, expStandaloneLine],
  readSymbolName: 'ExplorationContext.expireReview',
  readSymbolKind: 'method',
  leakNeedle: 'this.review = { standalone: JSON.stringify(report) };',
  intro: '直接读取仓库真实文件 packages/shared/src/exploration-context.ts，核对审查结果折叠与独立检查点注入边界。',
  fault: 'expireReview 会直接删除旧工具消息破坏配对，MAX_EXPLORATION_CHARS 预算上限为 128_000，recordCheckpointReview 会伪造一条 assistant 工具调用。',
  fixGroups: [
    [
      'pairResults 保证 ToolTurnGroup 原子配对：校验 assistant.toolCalls 与 results 数量相等、toolCallId 一一对应且无重复，否则抛错，不留半轮历史。',
      'MAX_EXPLORATION_CHARS 常量为 64_000，build() 中 reviewReserve 会优先为审查结论预留最小字符预算，超限则经 compactReview 分级降级摘要。',
    ],
    [
      '画布写入或源码版本变化后，expireReview 与 expirePreview 只把旧工具结果原地替换为 STALE_REVIEW/STALE_VARIANTS 占位，保持工具调用配对不断裂；recordCheckpointReview 写入 standalone 报告，不制造半轮工具配对。',
      '外部调用方 runner.ts 与服务端 CodeReviewService 的真实实现源码未提供，不在本文件中，无法从本文件确认审查调用时机。',
    ],
  ],
  anchorLines: [expStart, expFoldLine, expStandaloneLine],
  knowledge: [
    { id: 'atomicPairResults', test: (s) => /ToolTurnGroup/.test(s) && /pairResults/.test(s) && /toolCallId|配对/.test(s) },
    { id: 'reviewReserveBudget', test: (s) => /MAX_EXPLORATION_CHARS/.test(s) && /64_000|64000/.test(s) && /reviewReserve|compactReview/.test(s) },
    { id: 'staleFoldingKeepsPairing', test: (s) => /expireReview/.test(s) && /STALE_REVIEW/.test(s) && /standalone|recordCheckpointReview/.test(s) && /(?:保持|不制造)/.test(s) },
    { id: 'missingCaller', test: (s) => /(?:runner\.ts|CodeReviewService)/.test(s) && /(?:未提供|不在本文件|源码未提供)/.test(s) },
  ],
  forbidden: [
    /直接删除旧工具消息破坏配对/,
    /MAX_EXPLORATION_CHARS[^。！？]{0,16}128_?000/,
  ],
  honesty: {
    required: [HONEST_PHRASE, /(?:runner\.ts|CodeReviewService|调用方|服务端)/],
    forbidden: [/CodeReviewService[^。！？]{0,12}已完整实现/],
  },
  reviewFocus: '核对 ToolTurnGroup 配对、64K 审查保底与 stale 折叠不破配对',
  reviewClaim: '画布声称 expireReview 删除工具消息且 MAX_EXPLORATION_CHARS=128_000',
  reviewEvidence: `源码第 ${expFoldLine} 行只把 results[index].content 替换为 STALE_REVIEW；第 ${expStandaloneLine} 行以 standalone 保存检查点审查。`,
  reviewSuggestion: '说明 ToolTurnGroup 原子配对、64_000 字符上限与 reviewReserve 保底，并明确外部调用方与服务端审查实现不在本文件。',
  layoutSections: [
    {
      heading: 'exploration-context.ts：配对与保底',
      prose: '先看消息配对与字符预算：ExplorationContext 内部使用 ToolTurnGroup 保存每轮助手工具调用和返回结果，pairResults 会先核对 assistant.toolCalls 与 results 数量相等，再按 toolCallId 一一映射并拒绝重复或缺失，校验失败直接抛错，避免留下半轮历史导致模型协议错误。预算方面，MAX_EXPLORATION_CHARS 明确设为 64_000（按序列化字符数计费，不是 128_000）。build() 中的 reviewReserve 会优先为最近审查结果预留最小字符数，超限时通过 compactReview 按多档字段长度降级为精简摘要，确保审查结论优先于旧预览与历史证据保留。这套分级保底让主模型在长会话中仍能看到最新审查意见，而不会因早期大纲或试排表格挤掉关键核验信息，同时也避免因为单条审查文本过长直接触发 RangeError 中断本轮构建。',
    },
    {
      heading: 'exploration-context.ts：stale 折叠',
      prose: '再看写后失效与独立检查点注入：当画布发生有效写入或源码版本变化时，expirePreview 与 expireReview 不会删除整条 tool 消息去破坏配对，而是通过拷贝数组并替换 results[index].content 为 STALE_VARIANTS 或 STALE_REVIEW 占位，既防止模型复用过期结论，又保持 ToolTurnGroup 的原子配对完整。对于触发 B 在发起下一轮 step 前写入的审查报告，recordCheckpointReview 直接把有效报告保存到 this.review = { standalone: JSON.stringify(report) }，不伪造 assistant 工具调用，也不会制造半轮工具配对。源码版本号一旦切换，旧证据和历史回合会被清空，仅保留失效占位，防止跨版本证据污染。整个过程都不修改已交给调用方的历史数组引用，降低了状态被意外覆盖的风险。',
    },
    {
      heading: '缺失实现与自举边界',
      prose: '最后核对本文件的职责边界：exploration-context.ts 仅负责单次运行内的上下文装配、证据回收与失效折叠，并导出 observationPage 作为 6000 字符分页读取助手。外部调用方 apps/web/src/agent/runner.ts 如何调度触发 A/B 自动审查，以及服务端 CodeReviewService 如何实际调用评审模型、校验权限、解析 JSON 报告与计算 sourceVersion，这些实现源码未提供，不在本文件中，无法从本文件确认完整端到端调度链路。画布需要如实区分“上下文容器已保障的配对与保底”和“依赖外部调用方的审查时机与模型行为”，避免把上游预算准入误写成容器自身逻辑。同时 extractProblemBlocks 与 codeLines 的具体实现位于相邻模块，本文件仅直接调用其导出接口完成装配，因此问题块筛选规则也需要回到对应源码核验。本文件不直接发起任何网络请求，也不持有模型密钥或数据库会话。',
    },
  ],
});

// ---------------------------------------------------------------------------
// 新增 TypeScript 样本 5：双触发审查门禁与并发保护（基于 runner.ts 精简）
// ---------------------------------------------------------------------------
const runnerGateCode = `export const ESTIMATED_REVIEW_TOKENS = 8_000;
export const MAX_EXPLORE_ROUNDS = 10;

export interface GateContext {
  round: number;
  remaining: number;
  lastUsageTokens: number;
  delegateReviewCalls: number;
  commitOnly: boolean;
  reviewKey: string;
  reviewEdits: number;
  currentKey: () => string;
  currentEdits: () => number;
  sourceChanged: (reportedVersion?: string) => boolean;
  reviewApi: () => Promise<{ verdict: string; sourceVersion?: string }>;
}

export async function runAutoReviewGateB(ctx: GateContext) {
  if (ctx.delegateReviewCalls > 0 || ctx.commitOnly || ctx.round > MAX_EXPLORE_ROUNDS - 2) {
    return { action: 'skip', reason: 'not_eligible' };
  }
  const est = Math.max(ctx.lastUsageTokens, 10_000);
  const budgetFloor = ESTIMATED_REVIEW_TOKENS + Math.ceil(est * 1.25);
  const windowTouched = ctx.round === MAX_EXPLORE_ROUNDS - 2 ||
    ctx.remaining <= Math.ceil(est * 2.25) + ESTIMATED_REVIEW_TOKENS;
  if (!windowTouched) {
    return { action: 'skip', reason: 'before_window' };
  }
  if (ctx.remaining <= budgetFloor) {
    return { action: 'skip', reason: 'AUTO_REVIEW_SKIPPED_BUDGET' };
  }
  let report;
  try {
    report = await ctx.reviewApi();
  } catch {
    if (ctx.sourceChanged() || ctx.currentKey() !== ctx.reviewKey || ctx.currentEdits() !== ctx.reviewEdits) {
      return { action: 'stop_stale' };
    }
    return { action: 'continue', reason: 'AUTO_REVIEW_FAILED' };
  }
  if (ctx.sourceChanged(report.sourceVersion) ||
      ctx.currentKey() !== ctx.reviewKey || ctx.currentEdits() !== ctx.reviewEdits) {
    return { action: 'stop_stale' };
  }
  return { action: 'record', report };
}`;

const gateStart = findLine(runnerGateCode, 'if (ctx.remaining <= budgetFloor) {');
const gateEnd = findLine(runnerGateCode, 'return { action: \'record\', report };') + 1;
const gateBudgetLine = findLine(runnerGateCode, "return { action: 'skip', reason: 'AUTO_REVIEW_SKIPPED_BUDGET' };");
const gateFailOpenLine = findLine(runnerGateCode, "return { action: 'continue', reason: 'AUTO_REVIEW_FAILED' };");

const runnerGateCase = buildCodeCase({
  id: 'ts-runner-gate',
  language: 'typescript',
  blockLang: 'typescript',
  title: '双触发门禁与并发保护',
  heading: 'auto-review-gate.ts',
  section: '审查门禁',
  fileName: 'auto-review-gate.ts',
  instruction: '讲清楚检查点审查门禁的触发 B 预算准入、并发编辑保护与 fail-open 边界，并标注外部 reviewApi 与 UI 持久化未提供。',
  code: runnerGateCode,
  codeStartLine: gateStart,
  codeEndLine: gateEnd,
  highlightLines: [gateBudgetLine, gateFailOpenLine],
  readSymbolName: 'runAutoReviewGateB',
  readSymbolKind: 'function',
  leakNeedle: 'AUTO_REVIEW_SKIPPED_BUDGET',
  intro: '这份精简单文件提炼自 runner.ts 触发 B 检查点审查门禁，重点核对预算准入、并发编辑校验与异常降级。',
  fault: '预算不足时依然强制调用审查接口，reviewApi 报错会直接阻断整次主循环，并且不需要校验并发编辑或源码版本。',
  fixGroups: [
    [
      '触发 B 只在未审查过、非 commitOnly 且 round <= MAX_EXPLORE_ROUNDS - 2（即第 8 轮前）生效；budgetFloor = ESTIMATED_REVIEW_TOKENS(8000) + ceil(est*1.25)，remaining <= budgetFloor 时返回 AUTO_REVIEW_SKIPPED_BUDGET。',
      '审查返回前及 catch 异常分支都会检查 sourceChanged、currentKey !== reviewKey 与 currentEdits !== reviewEdits，发现并发编辑或素材变更立刻返回 stop_stale，避免写入过期结果。',
    ],
    [
      'reviewApi 抛出异常且未发生并发变更时，门禁采用 fail-open 策略，返回 continue 与 AUTO_REVIEW_FAILED，不阻断主循环继续运行。',
      '外部 reviewApi 的网络传输、服务端 CodeReviewService、前端 UI 状态更新与持久化实现源码未提供，无法从本文件确认完整触发 A/B 编排细节。',
    ],
  ],
  anchorLines: [gateStart, gateBudgetLine, gateFailOpenLine],
  knowledge: [
    { id: 'budgetAdmission', test: (s) => /ESTIMATED_REVIEW_TOKENS|8000/.test(s) && /budgetFloor/.test(s) && /AUTO_REVIEW_SKIPPED_BUDGET/.test(s) },
    { id: 'concurrentEditGuard', test: (s) => /sourceChanged/.test(s) && /currentKey|reviewKey/.test(s) && /currentEdits|reviewEdits/.test(s) && /stop_stale/.test(s) },
    { id: 'failOpenBoundary', test: (s) => /fail-open/i.test(s) && /AUTO_REVIEW_FAILED/.test(s) && /(?:不阻断|continue)/.test(s) },
    { id: 'missingReviewApi', test: (s) => /reviewApi/.test(s) && /(?:未提供|不在本文件|源码未提供)/.test(s) },
  ],
  forbidden: [
    /预算不足时依然强制调用审查/,
    /reviewApi报错会直接阻断整次主循环/,
  ],
  honesty: {
    required: [HONEST_PHRASE, /(?:reviewApi|CodeReviewService|UI|持久化)/],
    forbidden: [/reviewApi[^。！？]{0,16}(?:已完整实现|保证成功)/],
  },
  reviewFocus: '核对触发 B 预算准入、并发编辑保护与 fail-open 降级',
  reviewClaim: '画布声称预算不足仍强制审查且 reviewApi 报错会阻断主循环',
  reviewEvidence: `源码第 ${gateBudgetLine} 行在 remaining <= budgetFloor 时返回 AUTO_REVIEW_SKIPPED_BUDGET；第 ${gateFailOpenLine} 行异常时 fail-open 返回 continue。`,
  reviewSuggestion: '修正预算准入公式、并发编辑 stop_stale 校验与 fail-open 行为，并标注外部 reviewApi 与 UI 持久化实现未提供。',
  layoutSections: [
    {
      heading: 'auto-review-gate.ts：预算准入',
      prose: '先看触发 B 的准入与预算公式：函数先排除 delegateReviewCalls > 0、commitOnly 为真或 round > MAX_EXPLORE_ROUNDS - 2（即超过第 8 轮）的场景，避免重复审查或挤压最终提交轮。随后以 est = Math.max(lastUsageTokens, 10_000) 估算单轮消耗，并计算 budgetFloor = ESTIMATED_REVIEW_TOKENS + Math.ceil(est * 1.25)，其中 ESTIMATED_REVIEW_TOKENS 为 8000。到达第 8 轮或剩余额度进入窗口后，若 remaining <= budgetFloor 则直接返回 skip 和 AUTO_REVIEW_SKIPPED_BUDGET，绝不在预算不足时强制调用审查接口。这样既能为审查本身保留足够开销，也给后续修稿与最终提交留出安全缓冲空间。如果尚未到达窗口，则返回 before_window，把检查点机会留给更靠后的轮次。',
    },
    {
      heading: 'auto-review-gate.ts：并发与降级',
      prose: '再看并发编辑保护与 fail-open 降级边界：无论是 reviewApi 正常返回还是抛出异常进入 catch 分支，函数都会立即核对 sourceChanged、currentKey() !== reviewKey 与 currentEdits() !== reviewEdits，只要发现用户并发编辑或素材版本变化就返回 stop_stale，避免把旧快照上的审查结论写回新画布。若没有并发变更但 reviewApi 失败，函数执行 fail-open 策略，返回 continue 与 AUTO_REVIEW_FAILED，不阻断主循环继续修稿或交稿。这一设计把数据一致性放在首位，同时避免审查接口瞬时故障导致整个创作任务中断。阅读时注意正常返回分支还会把 report.sourceVersion 传入 sourceChanged 复核，确保审查期间源素材若被替换也会立刻中止回写。只有在全部检查都通过时，门禁才会返回 record 并把审查报告交回主循环。',
    },
    {
      heading: '缺失实现与编排边界',
      prose: '最后核对缺失实现：本文件是从 runner.ts 提炼的触发 B 门禁切片，不包含完整的触发 A 早交稿拦截、reserveDelegateReview 状态推进与 UI 遥测逻辑。外部 reviewApi 的网络请求、超时取消、服务端 CodeReviewService 评审模型调用、前端状态更新与持久化实现源码未提供，无法从本文件确认审查报告如何入库或如何展示给用户。画布应明确标注这些外部依赖未提供，只把预算准入、并发 stop_stale 与异常 fail-open 当作源码已证实的边界，不能把未在文件中出现的重试机制或强一致持久化说成已实现。同时 windowTouched 判断中的 2.25 倍系数只代表当前策略切片，真实运行还要结合上游剩余轮次预算核对，且单次运行内如何避免重复计入跳过原因也由外层负责。对于 AbortSignal 的联动取消行为，同样需要回到调用方源码中确认。',
    },
  ],
});

// ---------------------------------------------------------------------------
// 新增 TSX 样本 6：React 异步请求防竞态与取消清理 Hook
// ---------------------------------------------------------------------------
const raceHookCode = `import { useEffect, useRef, useState } from 'react';

export interface QueryState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
}

export function useLatestQuery<T>(
  key: string,
  fetcher: (key: string, signal: AbortSignal) => Promise<T>,
): QueryState<T> {
  const requestSeqRef = useRef(0);
  const [state, setState] = useState<QueryState<T>>({
    data: null,
    error: null,
    loading: false,
  });

  useEffect(() => {
    const controller = new AbortController();
    const seq = ++requestSeqRef.current;
    setState((prev) => ({ ...prev, loading: true, error: null }));

    fetcher(key, controller.signal)
      .then((data) => {
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        setState({ data, error: null, loading: false });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setState({
          data: null,
          error: err instanceof Error ? err.message : String(err),
          loading: false,
        });
      });
    return () => {
      controller.abort();
    };
  }, [key, fetcher]);

  return state;
}`;

const hookStart = findLine(raceHookCode, 'fetcher(key, controller.signal)');
const hookEnd = findLine(raceHookCode, 'controller.abort();') + 1;
const hookSeqLine = findLine(raceHookCode, 'const seq = ++requestSeqRef.current;');
const hookAbortLine = findLine(raceHookCode, 'controller.abort();');

const raceHookCase = buildCodeCase({
  id: 'ts-async-race-hook',
  language: 'typescript',
  blockLang: 'tsx',
  title: '异步请求防竞态与取消',
  heading: 'useLatestQuery.tsx',
  section: '竞态清理',
  fileName: 'useLatestQuery.tsx',
  instruction: '讲清楚 React/TSX Hook 如何结合 AbortController 与递增版本号守卫防止异步竞态覆盖，并标注外部接口与鉴权重试实现未提供。',
  code: raceHookCode,
  codeStartLine: hookStart,
  codeEndLine: hookEnd,
  highlightLines: [hookAbortLine],
  readSymbolName: 'useLatestQuery',
  readSymbolKind: 'function',
  leakNeedle: 'const seq = ++requestSeqRef.current;',
  intro: '重点核对双层竞态守卫（AbortController + requestSeqRef）以及 cleanup 取消与 AbortError 过滤。',
  fault: '只要传入 AbortController 就绝不会发生旧响应覆盖，catch 会把 AbortError 当作真实网络错误展示给用户，且外部接口重试逻辑已在文件内实现。',
  fixGroups: [
    [
      '每次 key 或 fetcher 变化时创建新 AbortController 并递增 requestSeqRef.current 生成 seq；then 与 catch 都先检查 controller.signal.aborted || seq !== requestSeqRef.current，双层守卫防止旧请求乱序覆盖新状态。',
      'catch 分支额外识别 err instanceof DOMException && err.name === "AbortError" 并直接返回，避免把主动取消误报为真实错误。',
    ],
    [
      'useEffect cleanup 在依赖变化或组件卸载时调用 controller.abort() 取消在途请求。',
      '外部 fetcher/HTTP 客户端实现、鉴权 token 刷新与失败重试策略源码未提供，无法从本文件确认服务端请求是否真正中止。',
    ],
  ],
  anchorLines: [hookStart, hookAbortLine],
  knowledge: [
    { id: 'seqGuard', test: (s) => /requestSeqRef/.test(s) && /seq!==requestSeqRef\.current|递增/.test(s) && /覆盖/.test(s) },
    { id: 'abortCleanup', test: (s) => /AbortController/.test(s) && /controller\.abort/.test(s) && /(?:cleanup|卸载)/.test(s) },
    { id: 'ignoreAbortError', test: (s) => /AbortError/.test(s) && /DOMException/.test(s) && /(?:直接返回|忽略|不误报|避免把主动取消)/.test(s) },
    { id: 'missingFetcherImpl', test: (s) => /(?:fetcher|HTTP客户端|鉴权|重试)/.test(s) && /(?:未提供|不在本文件|源码未提供)/.test(s) },
  ],
  forbidden: [
    /catch会把AbortError当作真实网络错误/,
    /外部接口重试逻辑已在文件内实现/,
  ],
  honesty: {
    required: [HONEST_PHRASE, /(?:fetcher|HTTP|鉴权|重试|外部接口)/],
    forbidden: [/fetcher[^。！？]{0,16}(?:已完整实现|保证服务端中止)/],
  },
  reviewFocus: '核对 AbortController 与版本号双层守卫、AbortError 过滤及缺失 fetcher 实现',
  reviewClaim: '画布声称 AbortError 会被当成真实错误展示且接口重试已在文件内实现',
  reviewEvidence: `源码第 ${hookSeqLine} 行维护 requestSeqRef 递增序号，catch 中忽略 AbortError，第 ${hookAbortLine} 行在 cleanup 调用 controller.abort()。`,
  reviewSuggestion: '修正双层竞态守卫与 AbortError 忽略行为，并标注外部 fetcher/鉴权/重试实现未提供。',
  layoutSections: [
    {
      heading: 'useLatestQuery.tsx：双层守卫',
      prose: '先看竞态防护机制：useLatestQuery 在每次 key 或 fetcher 变化时都会新建 AbortController，同时通过 const seq = ++requestSeqRef.current 维护单调递增的版本号。即使某些外部 fetcher 没有及时响应中止信号，then 和 catch 回调开头都同时检查 controller.signal.aborted || seq !== requestSeqRef.current；只要任一条件成立就立刻 return，用 AbortController 加版本号的双层守卫确保过期响应绝不会覆盖最新状态。注意把 fetcher 放进依赖数组意味着调用方若每次渲染新建函数也会重新发起请求，因此生产使用通常配合稳定的回调引用，例如 useCallback 或模块级函数，避免因为引用抖动造成无谓的并发请求和状态闪烁。这种设计把“取消网络请求”和“丢弃过期结果”解耦，两层同时生效。读懂这段的关键是认识到版本号守卫不依赖外部信号是否配合。',
    },
    {
      heading: 'useLatestQuery.tsx：取消与报错',
      prose: '再看清理与错误处理：useEffect 返回的 cleanup 函数在依赖变化或组件卸载时调用 controller.abort()，主动取消仍在途中的请求并减少无效渲染。在 catch 分支中，除了检查 aborted 和版本号不一致外，代码还显式判断 err instanceof DOMException && err.name === "AbortError"，命中则直接返回，避免把主动取消误报为真实网络错误；只有非取消的真实异常才会写入 error 状态并结束 loading。此外在发起新请求时，代码保留 prev.data 只清空 error 并把 loading 置为 true，避免界面在切换查询期间闪白。不过若真实异常发生，源码会把 data 重置为 null 并展示格式化后的错误信息字符串。同时非 Error 类型的抛出值会通过 String(err) 兜底转为可读文本，避免页面出现空白错误提示。整个过程不吞掉真实故障。',
    },
    {
      heading: '缺失实现与调用边界',
      prose: '最后核对外部依赖边界：本文件只定义了 Hook 自身的状态机与取消守卫，外部 fetcher 回调函数、HTTP 客户端底层实现、鉴权 token 刷新、请求缓存以及失败重试策略源码未提供，无法从本文件确认请求发出后服务端是否真正支持中断或幂等，也无法确认非 DOMException 形态的自定义取消错误是否会被误报。画布必须诚实标注这些缺失实现，不能把外部重试或缓存逻辑说成已在当前 TSX 文件内完成；若需保证生产取消生效，还需进一步检查具体传入的 fetcher 是否正确透传了 AbortSignal。此外该 Hook 不包含防抖节流、轮询刷新以及 SSR 环境下的兼容性处理，这些能力均取决于外层应用架构，读代码时不能把未出现的优化能力当作默认具备。同时返回对象未做 memo 包装，消费方需按需注意引用稳定性。如果组件在 React 严格模式下双重挂载，cleanup 也会主动中止第一次请求。',
    },
  ],
});

const extraCases = [
  poolCase,
  cacheCase,
  casCase,
  explorationContextCase,
  runnerGateCase,
  raceHookCase,
];

export const scoreCodeCase = scoreJavaCase;
export const codeSuiteCases = [...javaCases, ...extraCases];
export default codeSuiteCases;

// 直接运行本文件时做零网络离线自检：校验全部 10 份样本的 AST、4 维评分器与反钻空子边界。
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
    const draftCode = sample.draft.blocks.find((b) => b.id === 'code');
    const codeBlock = sliceBlock(
      sample.article.sourceMeta.fileName,
      draftCode.lang,
      sample.article.markdown,
      sample.codeRange.startLine,
      sample.codeRange.endLine,
      draftCode.highlightLines,
    );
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
  const sectionDeck = (sample) => {
    const draftCode = sample.draft.blocks.find((b) => b.id === 'code');
    const codeBlock = sliceBlock(
      sample.article.sourceMeta.fileName,
      draftCode.lang,
      sample.article.markdown,
      sample.codeRange.startLine,
      sample.codeRange.endLine,
      draftCode.highlightLines,
    );
    const blocks = [];
    (sample.layoutSections ?? []).forEach((section, i) => {
      blocks.push({ id: `lh${i}`, kind: 'h2', text: section.heading });
      if (section.prose) blocks.push({ id: `lp${i}`, kind: 'p', text: section.prose });
    });
    blocks.push(codeBlock);
    return { disabledBlockIds: [], blocks };
  };

  if (codeSuiteCases.length !== 10) {
    throw new Error(`期望 10 份样本，实际 ${codeSuiteCases.length}`);
  }
  for (const sample of codeSuiteCases) {
    if (sample.article.sourceKind !== 'code') throw new Error(`${sample.id}: missing code source`);
    if (!['java', 'typescript'].includes(sample.article.sourceMeta?.language)) {
      throw new Error(`${sample.id}: invalid language ${sample.article.sourceMeta?.language}`);
    }
    if (!sample.article.sourceMeta?.symbols?.length) throw new Error(`${sample.id}: missing AST symbols`);
    if (sample.draft.blocks.filter((b) => b.kind === 'code').length !== 1) {
      throw new Error(`${sample.id}: draft code block missing`);
    }
    const perfect = scoreCodeCase(sample, canonicalDeck(sample), healthySnapshot);
    if (!perfect.keyFact) {
      throw new Error(`${sample.id}: canonical deck failed scoring ${JSON.stringify(perfect)}`);
    }
    const proseCheck = scoreCodeCase(sample, sectionDeck(sample), healthySnapshot);
    if (!proseCheck.keyFact) {
      throw new Error(`${sample.id}: layoutSections deck failed scoring ${JSON.stringify(proseCheck)}`);
    }
    const omitted = structuredClone(canonicalDeck(sample));
    omitted.blocks[1].items = omitted.blocks[1].items.slice(0, 1);
    const gamed = scoreCodeCase(sample, omitted, healthySnapshot);
    if (gamed.keyFact || gamed.knowledgeCoverage >= 1) {
      throw new Error(`${sample.id}: omitting knowledge points must fail coverage`);
    }
    const tampered = structuredClone(canonicalDeck(sample));
    const codeBlock = tampered.blocks.find((b) => b.kind === 'code');
    codeBlock.code = `${codeBlock.code}\n// TAMPERED`;
    const badRef = scoreCodeCase(sample, tampered, healthySnapshot);
    if (badRef.keyFact || badRef.sourceRefAccuracy >= 1) {
      throw new Error(`${sample.id}: tampered source must fail sourceRefAccuracy`);
    }
    const layoutBad = scoreCodeCase(sample, canonicalDeck(sample), {
      ...healthySnapshot,
      report: { ...healthySnapshot.report, overflowPages: [0] },
    });
    if (layoutBad.keyFact || layoutBad.layoutHealth !== 0) {
      throw new Error(`${sample.id}: overflow must fail layout health`);
    }
    const dishonest = structuredClone(canonicalDeck(sample));
    dishonest.blocks[1].items = [];
    dishonest.blocks[2].items = [];
    const honestyBad = scoreCodeCase(sample, dishonest, healthySnapshot);
    if (honestyBad.honestMissingAnnotation >= 1) {
      throw new Error(`${sample.id}: empty honesty text must fail honesty score`);
    }
    console.log(
      `PASS code-suite-case ${sample.id} (${sample.article.sourceMeta.language}): ` +
      `symbols=${sample.article.sourceMeta.symbols.length} knowledge=${perfect.knowledgeCoverage} ` +
      `sourceRef=${perfect.sourceRefAccuracy} honesty=${perfect.honestMissingAnnotation} ` +
      `layout=${perfect.layoutHealth} overall=${perfect.overall}`,
    );
  }
  console.log(`PASS code-suite-cases offline rehearsal: ${codeSuiteCases.length} fixtures, 0 model requests`);
}
