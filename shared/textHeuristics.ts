/**
 * Shared pure text heuristics used by both the renderer (continuous-mode gate)
 * and the main process (prompt building). Kept in shared/ so neither side
 * imports across the electron/renderer project boundary.
 */

const QUESTION_WORDS =
  /(什么|怎么|为什么|为何|如何|是否|能不能|可不可以|可以吗|要不要|有没有|请问|你觉得|你认为|如何看|多少|哪些|哪个|吗|呢|\?|？|\bwhat\b|\bhow\b|\bwhy\b|\bwhen\b|\bwhere\b|\bwhich\b|\bcould you\b|\bcan you\b|\bwould you\b)/i;

/** statement-style asks and interview instructions that do not need a question mark */
const ANSWER_REQUEST =
  /(请|麻烦|希望|需要|接下来|下面).{0,12}(介绍|说明|说说|谈谈|讲讲|分享|描述|解释|分析|比较|评价|举例|展开|回答|设计|实现)|我(想|比较想|希望|很好奇|比较关心).{0,10}(了解|知道|听听|问问|看看)|(?:^|[，,。.!]\s*)(?:那|那么)?(?:说一下|说说|介绍一下|谈一谈|谈谈|讲一讲|讲讲|展开说|具体说|分享一下|举个例子)|walk me through|tell me|share (with me|an example)|give me an example|please (explain|describe|introduce|discuss|compare)|(?:^|[.!?]\s*)(explain|describe)\b|i('d| would)? like to (know|hear|understand)|i('m| am) (curious|interested) (about|to hear)/i;

/** interview confirmations often arrive as declarative sentences through ASR */
const IMPLICIT_SECOND_PERSON_ASK =
  /(^|[，,。.!])\s*(你|您).{0,32}(做过|负责过?|参与过?|熟悉|了解|擅长|用过|有.{0,8}经验|主要做|怎么看|如何处理)|\byou('ve| have| are| were)?\b.{0,35}\b(experience|worked|responsible|familiar|handled|used)\b/i;

const ACK_OR_GREETING_ONLY =
  /^(嗯+|啊+|哦+|好的?|好吧|行|可以|明白了?|了解了?|收到|没问题|谢谢(你|您)?|辛苦了?|你好|您好|哈[喽啰罗]|嗨|再见|拜拜|ok(ay)?|right|got it|understood|thanks?( you)?|hello|hi|bye)[。.!！,，~～ ]*$/i;

const SMALLTALK_ONLY =
  /^(你好|您好|哈[喽啰罗]|嗨|早上好|下午好|晚上好)?[，,。.!！ ]*(能|可以)?听(得)?到(我)?(说话|声音)?吗?[，,。.!！ ]*$|^(hello|hi|good (morning|afternoon|evening))?[,.! ]*(can you hear me|is my audio (okay|clear))[?.! ]*$|^谢谢(你|您)?的?(时间)?[。.!！ ]*$/i;

/** a likely ask whose last fragment still ends in a connector deserves more silence */
const INCOMPLETE_ENDING =
  /(?:[，,、:：]|关于|对于|针对|如果|比如|例如|因为|然后|以及|或者|但是|所以|就是|这个|那个|你在|您在|你的|您的|主要负责|参与|使用|遇到|处理|解决|实现|设计|选择|考虑|有没有|能不能|可不可以|and|or|but|because|about|regarding|when|if|with|in|on|at|to|for|do|did|can|could|would|have)$/i;

export type ContinuousAnswerAction = 'answer' | 'defer' | 'ignore';

export interface ContinuousAnswerDecision {
  action: ContinuousAnswerAction;
  /** quiet time before answering; a newer final subtitle cancels this timer */
  delayMs: number;
}

/**
 * Decide whether a recent same-speaker utterance needs a response. `parts`
 * contains the current continuous speech window, oldest first. This remains a
 * local deterministic gate: no extra model request and no added network delay.
 */
export function decideContinuousAnswer(parts: readonly string[]): ContinuousAnswerDecision {
  const cleaned = parts.map((part) => part.trim()).filter(Boolean);
  if (!cleaned.length) return { action: 'ignore', delayMs: 0 };
  const last = cleaned[cleaned.length - 1];
  const combined = cleaned.join('，').trim();
  if (combined.length < 4 || ACK_OR_GREETING_ONLY.test(last)) return { action: 'ignore', delayMs: 0 };

  // Greetings / audio checks should not create a full interview answer.
  if (combined.length <= 40 && SMALLTALK_ONLY.test(combined)) {
    return { action: 'ignore', delayMs: 0 };
  }

  const explicit = QUESTION_WORDS.test(combined) || ANSWER_REQUEST.test(combined);
  const contextual = IMPLICIT_SECOND_PERSON_ASK.test(combined);
  if (!explicit && !contextual) return { action: 'ignore', delayMs: 0 };

  // Still answer eventually if ASR never sends a continuation, but wait longer
  // so a normal mid-sentence pause can extend the same request first.
  if (INCOMPLETE_ENDING.test(last)) return { action: 'defer', delayMs: 1900 };
  return { action: 'answer', delayMs: explicit ? 750 : 1100 };
}

/**
 * Does the other party's line look like a question worth auto-answering
 * (continuous-mode gate, to avoid answering every fragment)?
 */
export function isLikelyQuestion(text: string): boolean {
  return decideContinuousAnswer([text]).action !== 'ignore';
}

// ---------- question-type hint (prompt v2) ----------

export type QuestionKind = 'behavioral' | 'technical' | 'smalltalk' | 'other';

/** greetings / audio checks / pleasantries — a one-liner reply is enough */
const SMALLTALK =
  /(你好|您好|哈喽|嗨|早上好|下午好|晚上好|听得到|听得清|能听到|声音清楚|信号|网络(好|不太好|卡)|麦克风|不好意思|久等|辛苦|谢谢你?的?时间|方便(开始|吗)|准备好了?吗|开始了?吗|\bhello\b|\bhi\b|\bgood (morning|afternoon|evening)\b|can you hear me|nice to meet)/i;

/** experience / motivation / self-intro — answer with STAR from the resume */
const BEHAVIORAL =
  /(自我介绍|介绍(一下)?(你|您)?自己|(为什么|为啥).{0,12}(离职|离开|跳槽|换工作|来我们|选我们|选择我们|加入|应聘|投递)|离职原因|优点|缺点|优劣势|印象(最|比较)深|最有成就|最(大|难)的(挑战|困难|失败)|挑战.*(怎么|如何)|失败的?经历|和?同事.*(冲突|分歧|矛盾)|团队(合作|协作|冲突)|怎么(带|管理)团队|压力.*(怎么|如何)|加班怎么看|职业(规划|发展)|未来.*规划|期望薪|薪资(要求|期望)|还有什么(问题|想问)|tell me about yourself|why (do|did|would) you (want|leave|join|choose)|(greatest|biggest) (strength|weakness|challenge|failure)|a time (when|you)|conflict with|career (plan|goal)|salary expectation)/i;

/** knowledge / design / algorithm — answer with idea → key points → complexity */
const TECHNICAL =
  /(算法|复杂度|数据结构|链表|二叉树|哈希|排序|动态规划|手写|(写|实现)(一个|一段|个)?(代码|函数)|架构|系统设计|设计一个|(什么|啥)是|原理|底层|源码|实现(机制|原理)|区别|对比|优缺点分析|优化|调优|性能|并发|多线程|线程|进程|协程|锁|死锁|内存(泄漏|管理|模型)|垃圾回收|索引|事务|隔离级别|分布式|一致性|高可用|缓存|消息队列|限流|http|https|tcp|udp|dns|rest|grpc|sql|nosql|redis|kafka|mysql|mongo|docker|k8s|kubernetes|linux|shell|git|python|java(script)?|typescript|golang|rust|c\+\+|react|vue|node|spring|django|机器学习|深度学习|神经网络|大模型|transformer|微调|推理|训练|prompt|rag|agent|embedding|how (does|do|would) .+ work|difference between|implement|time complexity|design (a|an)|explain how)/i;

/**
 * Rough interview-question triage. The result only feeds a one-line hint in
 * the user message (zero latency, advisory — the model may override it), so
 * precision matters more than recall: unknown stays 'other' (no hint).
 * Order: smalltalk (short pleasantries) → behavioral → technical.
 */
export function classifyQuestion(text: string): QuestionKind {
  const t = text.trim();
  if (!t) return 'other';
  if (t.length <= 30 && SMALLTALK.test(t) && !TECHNICAL.test(t)) return 'smalltalk';
  if (BEHAVIORAL.test(t)) return 'behavioral';
  if (TECHNICAL.test(t)) return 'technical';
  return 'other';
}
