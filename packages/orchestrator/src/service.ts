// The orchestrator service: claims board tasks, starts one remote worker per attempt,
// follows it through the relay, decides the next step and settles the board task. It also reads
// every message a person writes in a task thread, and answers it, acts on it, or gives the work
// to the worker: the running one, or a new attempt of the reopened task.
//
// Wake sources (event based, one serialized tick at a time):
//   - board events (long-poll feed)            -> new or changed tasks
//   - telemetry from a live attempt (relay SSE) -> handled at once
//   - the next due timer (lease, token, watchdog)
//   - a sweep every `sweepSeconds`              -> catches anything missed
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BoardError, type board as openBoard, type BoardEventView, type MessageView } from '@vercel/board'
import { envelope, parseTelemetry, type BundlePartData, type Command, type PhaseData, type ResultData, type StartData, type Telemetry } from '@remilia/politburo-relay/messages'
import type { OrchestratorConfig } from './config.ts'
import { isLocalRepository, LOCAL_BRANCH, localRepository, type GitRepositories } from './git.ts'
import type { UsageLedger } from './usage-ledger.ts'
import { errorCode, type OperationsEventBody, type OperationsMonitor, type OperationsSnapshot, type WakeSource } from './operations.ts'
import { repositoryName, type GitHubClient, type PullRequest, type PullRequestStatus } from './github.ts'
import { attachReferences, describeOutcomes, findReferences, keepReferences, readReferences, type ReferenceRead } from './github-references.ts'
import { applicableActions, type ThreadAction, type ThreadAnswer, type ThreadAssistant, type ThreadFacts } from './thread-assistant.ts'
import { ATTENTION_LABEL, type RailwayOperations } from './railway-operations.ts'
import { PLAN_COMMAND_LABEL, PLAN_DOCUMENT_LABEL, PLAN_LABEL, PLAN_OF_LABEL, type PlanContext, type Planner } from './planner.ts'
import type { ListenerAction, ListenerOperations } from './listener-operations.ts'
import { launch, launchKey, recover, type Binding, type Journal, type Provider } from './launch.ts'
import { workerPrompt } from './launcher.ts'
import { workerFiles } from './worker-files.ts'
import { workerEnvironment, workerRoutes } from './worker-credentials.ts'
import { ACTIVITY_SCHEMA, RoundReport } from './round-report.ts'
import { DECISION_LABEL, DECISION_SCHEMA, decisionText, FOLLOWUP_DEPTH_LABEL, FOLLOWUP_OF_LABEL, type FinalDecider, type FinalDecision } from './final-decision.ts'
import { seal } from '@remilia/politburo-relay/sealed'
import { fixedRulesPolicy, limitStep, type NextStep, type NextStepPolicy } from './policy.ts'
import type { RelayClient, Subscription } from './relay-client.ts'
import { LIVE_STATES, type AttemptRecord, type StateStore } from './state.ts'

type Board = ReturnType<typeof openBoard>

export interface PartyRoute { label: string; provider: string; model: string }

export interface OrchestratorDependencies {
  config: OrchestratorConfig
  /** A handle that writes as the orchestrator's profile. */
  board: Board
  relay: RelayClient
  github: GitHubClient
  git: GitRepositories
  state: StateStore
  journal: Journal
  /** The party's model routes, in order. */
  routes: () => PartyRoute[]
  /** A launch provider for one attempt's prompt, started in the attempt's launch directory. */
  provider: (prompt: string, directory: string) => Provider
  /** Spend ledger writer; without it, usage is not recorded. */
  usage?: UsageLedger | null
  /** Receives the events of the operations view; without it, none are kept. */
  monitor?: OperationsMonitor | null
  /** Files of the worker client that every launch directory receives. */
  workerFiles?: () => Array<{ path: string; source: string }>
  policy?: NextStepPolicy
  /** The final decision after a finished round; without it, the fixed rules alone decide. */
  decider?: FinalDecider | null
  /** Answers people's messages in task threads; without it, the orchestrator does not read them. */
  assistant?: ThreadAssistant | null
  /** Plans with people in the threads of plan tasks; without it, plan tasks wait. */
  planner?: Planner | null
  /** The channels' Railway services; without it, Railway facts and actions are absent. */
  railway?: RailwayOperations | null
  /** The channels' local listeners; without it, listener facts and actions are absent. */
  listeners?: ListenerOperations | null
  /** A launch provider that sends an attempt's prompt to an existing cloud session; without it, every attempt gets a new session. */
  resume?: ((session: string, prompt: string, directory: string) => Provider) | null
  now?: () => number
  log?: (entry: Record<string, unknown>) => void
}

/** Least time between two edits of a round's thread reply while the round runs. */
const REPORT_EDIT_MS = 5_000
/** The label of the orchestrator's own status lines in a task thread. */
export const STATUS_LABEL = 'politburo.status'

class ClosedPullRequest extends Error {
  readonly url: string
  constructor(url: string) {
    super(`a closed PR exists: ${url}`)
    this.url = url
  }
}
const MAX_FAULTS = 3
/** At most 64 bundle parts (about 2.3 MiB of bundle) for one round. */
const MAX_BUNDLE_PARTS = 64
const PRIORITY: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3, lowest: 4 }

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
/** The relay takes 64 KiB per message; a command stays under 60 KiB, counted in bytes. */
const COMMAND_BYTES = 60 * 1024
const fitsCommand = (command: unknown) => Buffer.byteLength(JSON.stringify(command), 'utf8') <= COMMAND_BYTES
/** Worker text is untrusted: no mentions, no control characters, bounded. */
const workerText = (text: string, max = 3_000) =>
  text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').replace(/@/g, '@\u200b').slice(0, max)

/** The brief of a follow-up attempt: the task, then what people asked for since, oldest first. */
export function followupBrief(text: string, requests: string[]): string {
  return [
    text, '',
    'Follow-up requests from the task thread, oldest first. The work of earlier attempts is on the task branch; continue from it.',
    ...requests.map((request) => `- ${request.replace(/\n+/g, ' ')}`),
  ].join('\n')
}

type Resolved = Required<OrchestratorDependencies>

export class Orchestrator {
  readonly #d: Resolved
  /** In memory: the last lease renewal of each live attempt. */
  readonly #leaseRenewedAt = new Map<string, number>()
  readonly #subscriptions = new Map<string, Subscription>()
  readonly #faults = new Map<string, number>()
  /** The worker public key each attempt's credentials were last sealed for. */
  readonly #sealedFor = new Map<string, string>()
  /** Each live attempt's current round reply, and when it was last edited. */
  readonly #reports = new Map<string, { report: RoundReport; editedAt: number }>()
  /** Attempts whose round a model decided: the steps it leads to record no decision of their own. */
  readonly #modelDecided = new Set<string>()
  readonly #skipped = new Set<string>()
  /** Steering and follow-up commands sent to running workers, by command id, until the worker answers. */
  readonly #instructions = new Map<string, { taskId: string; text: string }>()
  /** People's thread messages wait here for the orchestrator model, one at a time, apart from the ticks. */
  #threadChain: Promise<void> = Promise.resolve()
  readonly #planChains = new Map<string, Promise<void>>()
  readonly #planStarted = new Set<string>()
  #chain: Promise<void> = Promise.resolve()
  #wakeQueued = false
  #timer: NodeJS.Timeout | undefined
  #sweep: NodeJS.Timeout | undefined
  #events: AbortController | undefined
  #actor = ''
  #stopped = false
  readonly #wakeSources = new Set<WakeSource>()
  #statistics: NodeJS.Timeout | undefined

  constructor(dependencies: OrchestratorDependencies) {
    const log = (entry: Record<string, unknown>): void => {
      process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`)
    }
    this.#d = { policy: fixedRulesPolicy, now: Date.now, log, workerFiles: () => workerFiles(), usage: null, monitor: null, decider: null, assistant: null, planner: null, resume: null, railway: null, listeners: null, ...dependencies }
  }

  /** Recovers live attempts, then follows board events and starts the sweep. */
  async start(): Promise<void> {
    this.#actor = (await this.#d.board.me()).actor
    for (const schema of [ACTIVITY_SCHEMA, DECISION_SCHEMA]) {
      await this.#d.board.createSchema(schema as unknown as Parameters<Board['createSchema']>[0])
        .catch((error: Error) => this.#d.log({ event: 'schema_create_failed', schema: schema.name, message: error.message }))
    }
    await this.#serial(() => this.#recover())
    this.#events = new AbortController()
    void this.#followEvents(this.#events.signal)
    this.#sweep = setInterval(() => this.wake('sweep'), this.#d.config.sweepSeconds * 1000)
    if (this.#d.monitor) {
      void this.#readRelayStatistics()
      this.#statistics = setInterval(() => void this.#readRelayStatistics(), this.#d.config.operations.relayStatisticsSeconds * 1000)
      this.#statistics.unref?.()
    }
    this.wake('start')
  }

  /** The operations view's snapshot. */
  operations(): OperationsSnapshot | null {
    return this.#d.monitor?.snapshot({
      actor: this.#actor, live: this.#d.state.live(), liveLimit: this.#d.config.admission.liveAttempts,
      outbox: this.#d.state.pending().length, sweepSeconds: this.#d.config.sweepSeconds,
      watchdogDue: (attempt) => this.#watchdogDue(attempt),
    }) ?? null
  }

  #emit(body: OperationsEventBody): void {
    this.#d.monitor?.record(body)
  }

  async #readRelayStatistics(): Promise<void> {
    const monitor = this.#d.monitor
    if (!monitor || this.#stopped) return
    const was = monitor.relayView.reachable
    try {
      const { statistics, latencyMs } = await this.#d.relay.statistics()
      monitor.relay({ reachable: true, latency_ms: latencyMs, error: null, statistics })
    } catch (error) {
      const code = errorCode(error)
      monitor.relay({ reachable: false, latency_ms: null, error: code })
      if (was !== false) this.#emit({ kind: 'fault', component: 'relay', code })
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true
    this.#events?.abort()
    clearInterval(this.#sweep)
    clearInterval(this.#statistics)
    clearTimeout(this.#timer)
    for (const subscription of this.#subscriptions.values()) subscription.close()
    this.#subscriptions.clear()
    await this.#threadChain
    await this.#chain
    // A tick that was running can have started an attempt and opened its subscription.
    for (const subscription of this.#subscriptions.values()) subscription.close()
    this.#subscriptions.clear()
  }

  /** Requests one tick; several requests before it runs collapse into one. */
  wake(source: WakeSource = 'request'): void {
    if (this.#stopped) return
    this.#wakeSources.add(source)
    if (this.#wakeQueued) return
    this.#wakeQueued = true
    void this.#serial(async () => {
      this.#wakeQueued = false
      const sources = [...this.#wakeSources]
      this.#wakeSources.clear()
      await this.#tick(sources)
    })
  }

  /** Runs one tick and waits for it; for tests and the status command. */
  async tick(): Promise<void> {
    await this.#serial(() => this.#tick(['request']))
  }

  #serial(fn: () => Promise<void>): Promise<void> {
    const next = this.#chain.then(fn).catch((error: unknown) => {
      this.#d.log({ event: 'error', message: error instanceof Error ? error.message : String(error) })
    })
    this.#chain = next
    return next
  }

  async #followEvents(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        for await (const event of this.#d.board.events({ last: 1 }, { signal })) {
          this.wake('board')
          this.#onBoardEvent(event)
        }
      } catch {
        if (signal.aborted) return
        await new Promise((resolve) => setTimeout(resolve, 5_000))
      }
    }
  }

  // --- one tick -------------------------------------------------------------

  async #tick(sources: WakeSource[]): Promise<void> {
    const now = this.#d.now()
    const started = performance.now()
    let status: Awaited<ReturnType<Board['status']>>
    try {
      status = await this.#d.board.status()
      this.#d.monitor?.board({ reachable: true, paused: status.paused, pause_epoch: status.pauseEpoch, error: null })
    } catch (error) {
      this.#d.monitor?.board({ reachable: false, error: errorCode(error) })
      this.#emit({ kind: 'fault', component: 'board', code: errorCode(error) })
      throw error
    }
    try {
      await this.#tickWork(status, now)
    } finally {
      this.#emit({ kind: 'tick', sources, live: this.#d.state.live().length, duration_ms: Math.round(performance.now() - started) })
    }
  }

  async #tickWork(status: Awaited<ReturnType<Board['status']>>, now: number): Promise<void> {
    await this.#flushOutbox()
    for (const attempt of this.#d.state.live()) {
      if (status.paused && attempt.state !== 'stopping') await this.#stopAttempt(attempt, 'the board is paused')
      await this.#maintain(attempt, now)
    }
    if (!status.paused) {
      await this.#reopenForFollowups()
      await this.#admit(now, status.pauseEpoch)
    }
    this.#scheduleTimer()
  }

  async #flushOutbox(): Promise<void> {
    for (const command of this.#d.state.pending()) {
      try {
        const body = JSON.parse(command.body) as { type?: unknown; task?: unknown }
        await this.#d.relay.post(command.channel, body)
        this.#d.state.sent(command.id)
        this.#emit({ kind: 'command', channel: command.channel, task: String(body.task ?? ''), type: String(body.type ?? ''), bytes: command.body.length, outcome: 'sent' })
      } catch (error) {
        this.#d.log({ event: 'relay_post_failed', channel: command.channel, message: (error as Error).message })
        this.#emit({ kind: 'fault', component: 'relay', code: errorCode(error), channel: command.channel })
        return
      }
    }
  }

  #queue(attempt: AttemptRecord, command: Command): void {
    this.#d.state.queue({ id: command.id, channel: attempt.channel, body: JSON.stringify(command) }, this.#d.now())
  }

  async #send(attempt: AttemptRecord, command: Command): Promise<void> {
    this.#queue(attempt, command)
    await this.#flushOutbox()
  }

  #held(attempt: AttemptRecord) {
    return this.#d.board.tasks.held(attempt.taskId, { epoch: attempt.claimEpoch, token: attempt.claimToken })
  }

  /** A status line of the orchestrator in the task thread; the board shows it apart from the conversation. */
  async #reply(taskId: string, text: string): Promise<void> {
    try {
      await this.#d.board.reply(taskId, { text: text.replace(/^Orchestrator: /, ''), labels: { [STATUS_LABEL]: 'orchestrator' } })
      this.#emit({ kind: 'board', action: 'reply', task: taskId })
    } catch (error) {
      this.#d.log({ event: 'board_reply_failed', task: taskId, message: (error as Error).message })
      this.#emit({ kind: 'fault', component: 'board', code: errorCode(error), task: taskId })
    }
  }

  #transition(attempt: AttemptRecord, change: Partial<AttemptRecord>, reason?: string): void {
    this.#d.state.update(attempt.attemptId, change)
    Object.assign(attempt, change)
    if (change.state) {
      this.#d.log({ event: 'attempt_state', attempt: attempt.attemptId, task: attempt.taskId, channel: attempt.channel, state: change.state, reason })
      this.#emit({ kind: 'attempt', attempt: attempt.attemptId, task: attempt.taskId, channel: attempt.channel, state: change.state })
      if (change.state === 'settled') {
        this.#d.monitor?.settled(attempt)
        this.#reports.delete(attempt.attemptId)
      }
    }
  }

  /** The board call of a held claim, recorded for the operations view. */
  async #settle(attempt: AttemptRecord, action: 'complete' | 'fail' | 'release' | 'block', call: () => Promise<unknown>): Promise<void> {
    await call()
    this.#emit({ kind: 'board', action, task: attempt.taskId, channel: attempt.channel })
  }

  // --- people's messages in task threads -------------------------------------

  /**
   * A message from anyone but the orchestrator goes to the orchestrator model: in a task thread,
   * and in the chat of a channel with Railway services.
   */
  #onBoardEvent(event: BoardEventView): void {
    if ((!this.#d.assistant && !this.#d.planner) || event.type !== 'message.posted') return
    const message = event.message
    if (!message) return
    const root = message.re ?? message.id
    if (message.by.actor === this.#actor || message.by.principal === this.#actor) return
    if (message.labels[STATUS_LABEL] || message.blocks.length > 0 || !message.text.trim()) return
    // A worker's question takes the first reply as its answer.
    if (this.#d.state.live().some((attempt) => attempt.taskId === root && attempt.state === 'waiting_answer')) return
    this.#threadChain = this.#threadChain
      .then(() => this.#assist(root, message))
      .catch((error: unknown) => this.#d.log({ event: 'thread_message_failed', task: root, message: error instanceof Error ? error.message : String(error) }))
  }

  async #assist(taskId: string, message: MessageView): Promise<void> {
    const thread = await this.#d.board.thread(taskId)
    const root = thread.message
    if (root.task && root.labels[PLAN_LABEL]) {
      if (message.id === root.id) this.#startPlan(root)
      else if (this.#d.planner) this.#queuePlan(taskId, () => this.#planMessage(root, message, thread.replies))
      return
    }
    if (!this.#d.assistant) return
    // A new task's own text is its brief, not a message to answer.
    if (message.id === root.id && root.task) return
    const railway = await this.#railwayFacts(root.channel)
    const local = await this.#localFacts(root.channel)
    // Outside a task, only a channel with a deployment has the orchestrator in its chat.
    if (!root.task && !railway && !local) return
    const attempts = root.task ? this.#d.state.forTask(taskId) : []
    const live = attempts.find((attempt) => LIVE_STATES.includes(attempt.state)) ?? null
    const latest = attempts.at(-1) ?? null
    const repository = latest?.repository ?? null
    let pull: PullRequestStatus | null = null
    if (repository && latest && !isLocalRepository(repository)) {
      try {
        const found = await this.#d.github.findPullRequest(repository, latest.branch)
        if (found) pull = await this.#d.github.pullRequestStatus(repository, found.number)
      } catch (error) {
        this.#d.log({ event: 'github_read_failed', task: taskId, message: (error as Error).message })
      }
    }
    const snapshot = this.#d.monitor ? this.operations() : null
    const phaseOf = (attempt: AttemptRecord) => snapshot?.attempts.find((row) => row.attempt_id === attempt.attemptId)?.phase?.phase ?? null
    const name = (by: MessageView['by'], author: MessageView['author']) => (by.actor === this.#actor ? 'orchestrator' : author?.name ?? by.actor)
    const base: Omit<ThreadFacts, 'actions'> = {
      channel: root.channel,
      task: root.task ? {
        id: taskId, state: root.task.state, brief: workerText(root.text, 6_000),
        result: root.task.result ? workerText(root.task.result, 2_000) : null, decision: root.labels[DECISION_LABEL] ?? null,
      } : null,
      railway,
      local,
      repository: { name: repository ?? 'none yet', kind: repository && isLocalRepository(repository) ? 'local' : 'github' },
      attempts: attempts.map((attempt) => ({
        no: attempt.attemptNo, state: attempt.state, outcome: attempt.outcome, round: attempt.round, phase: phaseOf(attempt), cost_usd: attempt.costUsd, branch: attempt.branch,
      })),
      worker: live ? { state: live.state, round: live.round, phase: phaseOf(live) } : null,
      pull_request: pull && {
        url: pull.url, number: pull.number, title: pull.title, state: pull.state, draft: pull.draft, merged: pull.merged,
        mergeable: pull.mergeable, mergeable_state: pull.mergeableState, combined_status: pull.combinedStatus, checks: pull.checks.slice(0, 30),
      },
      thread: [...(root.task || root.id === message.id ? [] : [root]), ...thread.replies].filter((reply) => reply.id !== message.id).slice(-20)
        .map((reply) => ({ by: name(reply.by, reply.author), text: workerText(reply.text, 1_500) })),
      message: { by: name(message.by, message.author), text: workerText(message.text, 8_000) },
    }
    const facts: ThreadFacts = { ...base, actions: applicableActions(base) }
    let answer: ThreadAnswer
    try {
      answer = await this.#d.assistant!.answer(facts)
    } catch (error) {
      this.#d.log({ event: 'thread_answer_failed', task: taskId, message: (error as Error).message })
      await this.#reply(taskId, `Orchestrator: the orchestrator model did not answer (${(error as Error).message.slice(0, 200)}).`)
      return
    }
    const by = name(message.by, message.author)
    await this.#serial(() => this.#actOnThreadAnswer(taskId, root.channel, root.task ? taskId : null, answer, pull, message.id, by, message.text))
  }

  // --- plan tasks ---------------------------------------------------------------

  /** One plan task's messages go to the model in order; other threads do not wait for them. */
  #queuePlan(taskId: string, work: () => Promise<void>): void {
    const next = (this.#planChains.get(taskId) ?? Promise.resolve())
      .then(work)
      .catch((error: unknown) => this.#d.log({ event: 'plan_message_failed', task: taskId, message: error instanceof Error ? error.message : String(error) }))
    this.#planChains.set(taskId, next)
    void next.then(() => { if (this.#planChains.get(taskId) === next) this.#planChains.delete(taskId) })
  }

  /** A plan task's first round, once per run of the orchestrator, when its thread holds no plan yet. */
  #startPlan(root: MessageView): void {
    if (!this.#d.planner || this.#planStarted.has(root.id)) return
    this.#planStarted.add(root.id)
    this.#queuePlan(root.id, async () => {
      const { message, replies } = await this.#d.board.thread(root.id)
      if (replies.some((reply) => reply.labels[PLAN_DOCUMENT_LABEL] && reply.by.actor === this.#actor)) return
      await this.#planMessage(message, message, replies)
    })
  }

  async #planContext(root: MessageView): Promise<PlanContext> {
    const page = await this.#d.board.channels({ prefix: root.channel, limit: 100 })
    const settings = page.channels.find((channel) => channel.path === root.channel)?.settings ?? null
    return {
      task: root.id, channel: root.channel,
      repository: settings?.repository ? repositoryName(settings.repository) : localRepository(root.channel),
      railway: await this.#railwayFacts(root.channel),
    }
  }

  async #planMessage(root: MessageView, message: MessageView, replies: MessageView[]): Promise<void> {
    const name = (view: MessageView) => (view.by.actor === this.#actor ? 'orchestrator' : view.author?.name ?? view.by.actor)
    const brief = { by: name(root), text: workerText(root.text, 16_000) }
    if (message.labels[PLAN_COMMAND_LABEL] === 'execute') return this.#executePlan(root, brief)
    if (root.labels[PLAN_LABEL] !== 'planning') return
    const context = await this.#planContext(root)
    let round
    try {
      round = await this.#d.planner!.round(context, brief, message.id === root.id ? null : { by: name(message), text: workerText(message.text, 16_000) })
    } catch (error) {
      this.#d.log({ event: 'plan_round_failed', task: root.id, message: (error as Error).message })
      await this.#reply(root.id, `Orchestrator: the orchestrator model did not answer (${(error as Error).message.slice(0, 200)}).`)
      return
    }
    if (round.reply) await this.#d.board.reply(root.id, workerText(round.reply, 8_000))
    // The orchestrator keeps the current plan in one message, made the first time.
    const document = replies.find((reply) => reply.labels[PLAN_DOCUMENT_LABEL] && reply.by.actor === this.#actor)
    if (round.plan) {
      if (document) await this.#d.board.edit(document.id, round.plan)
      else await this.#d.board.reply(root.id, { text: round.plan, labels: { [PLAN_DOCUMENT_LABEL]: 'current' } })
    }
    this.#emit({ kind: 'board', action: 'reply', task: root.id })
    this.#d.log({ event: 'plan_round', task: root.id })
  }

  /**
   * Executes a plan: the model splits it into tasks; the orchestrator makes the private GitHub
   * repository and the Railway project the plan asks for, links them to the channel, creates the
   * tasks with their dependencies, and completes the plan task.
   */
  async #executePlan(root: MessageView, brief: { by: string; text: string }): Promise<void> {
    if (root.labels[PLAN_LABEL] !== 'planning') return this.#reply(root.id, 'Orchestrator: this plan is executed already.')
    const fail = (step: string, error: unknown) => {
      this.#d.log({ event: 'plan_execute_failed', task: root.id, step, message: (error as Error).message })
      return this.#reply(root.id, `Orchestrator: the plan is not executed: ${step} failed (${(error as Error).message.slice(0, 300)}).`)
    }
    const context = await this.#planContext(root)
    let execution
    try {
      execution = await this.#d.planner!.execute(context, brief)
    } catch (error) {
      return fail('splitting the plan into tasks', error)
    }
    const done: string[] = []
    const channelSettings = async () => {
      const page = await this.#d.board.channels({ prefix: root.channel, limit: 100 })
      return page.channels.find((channel) => channel.path === root.channel)?.settings ?? { repository: null, routes: [] }
    }
    if (execution.repository) {
      try {
        const settings = await channelSettings()
        if (!settings.repository) {
          const url = await this.#d.github.createPrivateRepository(execution.repository)
          await this.#d.board.configureChannel(root.channel, { ...settings, repository: url } as never)
          done.push(`Private repository ${url} is created and linked to #${root.channel}.`)
        }
      } catch (error) {
        return fail('creating the repository', error)
      }
    }
    if (execution.railway && this.#d.railway?.available) {
      try {
        const settings = await channelSettings() as { railway?: unknown; local?: unknown }
        if (!settings.railway && !settings.local) {
          const project = await this.#d.railway.createProject({ name: execution.railway.project }, 'orchestrator')
          if (!project.production) throw new Error(`the project ${project.name} has no production environment`)
          await this.#d.board.configureChannel(root.channel, {
            ...settings, railway: { projectId: project.id, projectName: project.name, environmentId: project.production.id, services: [] },
          } as never)
          const services: string[] = []
          for (const name of execution.railway.services) {
            const service = await this.#d.railway.createService(root.channel, { name }, 'orchestrator')
            const current = await channelSettings() as { railway: { services: Array<{ id: string; name: string }> } }
            await this.#d.board.configureChannel(root.channel, {
              ...current, railway: { ...current.railway, services: [...current.railway.services, { id: service.id, name: service.name }] },
            } as never)
            services.push(service.name)
          }
          done.push(`Railway project ${project.name} is created and linked${services.length ? `, with ${services.join(', ')}` : ''}.`)
        }
      } catch (error) {
        return fail('creating the Railway project', error)
      }
    }
    let created: MessageView[]
    try {
      created = await this.#d.board.tasks.createMany(root.channel, execution.tasks.map((task) => ({
        key: task.key, text: workerText(`${task.title}\n\n${task.brief}`, 8_000), labels: { [PLAN_OF_LABEL]: root.id },
        needs: task.needs.map((key) => ({ key })),
      })))
    } catch (error) {
      return fail('creating the tasks', error)
    }
    const idOf = new Map(execution.tasks.map((task, i) => [task.key, created[i]!.id]))
    const lines = execution.tasks.map((task) => `#${idOf.get(task.key)} ${task.title}${task.needs.length ? ` (after ${task.needs.map((key) => `#${idOf.get(key)}`).join(', ')})` : ''}`)
    await this.#d.board.label(root.id, { set: { [PLAN_LABEL]: 'executed' } })
      .catch((error: Error) => this.#d.log({ event: 'plan_label_failed', task: root.id, message: error.message }))
    try {
      const claim = await this.#d.board.tasks.claim(root.id, { lease: 60 })
      await claim.complete(`Plan executed: ${lines.length} tasks, ${created.map((task) => `#${task.id}`).join(', ')}.`)
    } catch (error) {
      this.#d.log({ event: 'plan_complete_failed', task: root.id, message: (error as Error).message })
    }
    await this.#d.board.reply(root.id, [execution.reply, ...done, lines.join('\n')].filter(Boolean).join('\n\n'))
      .catch((error: Error) => this.#d.log({ event: 'board_reply_failed', task: root.id, message: error.message }))
    this.#emit({ kind: 'board', action: 'complete', task: root.id, channel: root.channel })
    this.#d.log({ event: 'plan_executed', task: root.id, tasks: created.map((task) => task.id) })
    this.wake('request')
  }

  /** The local deployment facts of a channel, or null. */
  async #localFacts(channel: string): Promise<ThreadFacts['local']> {
    const operations = this.#d.listeners
    if (!operations?.available) return null
    let dockerfile: string
    try {
      dockerfile = (await operations.channel(channel)).local.dockerfile
    } catch {
      return null
    }
    const statuses = await operations.statuses(channel).catch(() => [])
    const listeners = await Promise.all(statuses.map(async (status) => ({
      name: status.name, subpath: status.subpath || '.', port: status.port, running: status.container?.running ?? null,
      endpoints: status.endpoints.map((endpoint) => `${endpoint.interface} ${endpoint.address}:${endpoint.port} ${endpoint.open ? `open ${endpoint.connect_ms} ms` : 'closed'} since ${endpoint.since}`),
      last_build: status.last_build ? `${status.last_build.branch} ${status.last_build.commit.slice(0, 7)} at ${status.last_build.at}` : null,
      log_tail: (await operations.logs(channel, status.id, 20).catch(() => [])).map((line) => workerText(line, 300)),
    })))
    return { dockerfile: workerText(dockerfile, 16_000), listeners }
  }

  /** The Railway facts of a channel with Railway services, or null. */
  async #railwayFacts(channel: string): Promise<ThreadFacts['railway']> {
    const operations = this.#d.railway
    if (!operations?.available) return null
    let settings: Awaited<ReturnType<RailwayOperations['channel']>>
    try {
      settings = await operations.channel(channel)
    } catch {
      return null
    }
    const railway = settings.railway
    return {
      project: railway.projectName, project_id: railway.projectId, environment_id: railway.environmentId,
      services: railway.services.map((service) => ({ name: service.name, id: service.id })),
    }
  }

  /** Does what the orchestrator model chose, then posts its reply in the thread with the outcome of each action. */
  async #actOnThreadAnswer(rootId: string, channel: string, taskId: string | null, answer: ThreadAnswer, pull: PullRequest | null, messageId: string, by: string, personText = ''): Promise<void> {
    const outcomes: string[] = []
    const latest = taskId ? this.#d.state.forTask(taskId).at(-1) ?? null : null
    for (const action of answer.actions) outcomes.push(await this.#threadAction(channel, taskId, action, pull, latest, by))
    let work: 'worker' | 'followup' | null = null
    if (answer.work && taskId) {
      // The model rewrites the request; the GitHub references of the person's own message go with it.
      const outcome = await this.#threadWork(taskId, keepReferences(answer.work.text, personText), answer.work.mode, messageId)
      work = outcome.work
      outcomes.push(outcome.text)
    } else if (answer.work) {
      outcomes.push(await this.#createChannelTask(channel, keepReferences(answer.work.text, personText)))
    }
    const taskIdForEvents = taskId ?? rootId
    const text = [answer.reply ? workerText(answer.reply, 4_000) : '', ...outcomes].filter(Boolean).join('\n\n')
    if (text) {
      try {
        await this.#d.board.reply(rootId, text)
        this.#emit({ kind: 'board', action: 'reply', task: taskIdForEvents })
      } catch (error) {
        this.#d.log({ event: 'board_reply_failed', task: taskIdForEvents, message: (error as Error).message })
      }
    }
    this.#emit({ kind: 'thread', task: taskIdForEvents, ...(latest ? { channel: latest.channel } : {}), reply: answer.reply !== '', actions: answer.actions.map((action) => action.name), work })
    this.#d.log({ event: 'thread_message', task: taskIdForEvents, reply: answer.reply !== '', actions: answer.actions.map((action) => action.name), work })
  }

  /** A task of the channel from a request in its chat: the first line is its title. */
  async #createChannelTask(channel: string, text: string): Promise<string> {
    try {
      const { task } = await this.#d.board.tasks.create(channel, { text: workerText(text, 8_000) })
      this.wake('request')
      return `Task #${task.id} is created for it.`
    } catch (error) {
      this.#d.log({ event: 'channel_task_create_failed', channel, message: (error as Error).message })
      return `Creating the task failed: ${(error as Error).message.slice(0, 300)}`
    }
  }

  /** A task in the channel that waits for a person; the orchestrator never claims it. */
  async #attention(channel: string, text: string): Promise<string> {
    const { task } = await this.#d.board.tasks.create(channel, { text: workerText(text, 8_000), labels: { [ATTENTION_LABEL]: 'orchestrator' } })
    await this.#d.board.tasks.block(task.id, 'Needs a decision of a person.', { kind: 'needs_input' })
      .catch((error: Error) => this.#d.log({ event: 'attention_block_failed', task: task.id, message: error.message }))
    return task.id
  }

  async #threadAction(channel: string, taskIdOrNull: string | null, action: ThreadAction, pull: PullRequest | null, latest: AttemptRecord | null, by: string): Promise<string> {
    if (action.name === 'needs_attention') {
      try {
        return `Task #${await this.#attention(channel, action.text!)} waits for a person.`
      } catch (error) {
        return `Creating the task failed: ${(error as Error).message.slice(0, 300)}`
      }
    }
    if (action.name.startsWith('listener_')) {
      const operations = this.#d.listeners
      if (!operations) return 'Local listeners are not set up for the orchestrator.'
      try {
        if (action.name === 'listener_dockerfile') return `Listener: ${await operations.setDockerfile(channel, action.text!, by)}.`
        const listener = await operations.listenerNamed(channel, action.service!)
        return `Listener: ${await operations.act(channel, listener.id, action.name.slice('listener_'.length) as ListenerAction, by)}.`
      } catch (error) {
        this.#d.log({ event: 'thread_action_failed', channel, action: action.name, message: (error as Error).message })
        return `${action.name.replace('_', ' ')} failed: ${(error as Error).message.slice(0, 600)}`
      }
    }
    const taskId = taskIdOrNull!
    const repository = latest?.repository ?? ''
    const github = (name: 'ready' | 'merge' | 'close' | 'reopen') =>
      this.#emit({ kind: 'github', action: name, repository, task: taskId, ...(latest ? { channel: latest.channel } : {}) })
    try {
      switch (action.name) {
        case 'pr_ready':
          await this.#d.github.markReady(pull!, repository)
          github('ready')
          return `Pull request #${pull!.number} is ready for review.`
        case 'pr_merge': {
          const sha = await this.#d.github.merge(repository, pull!.number, action.merge_method ?? 'squash')
          github('merge')
          return `Pull request #${pull!.number} is merged (${action.merge_method ?? 'squash'}, ${sha.slice(0, 12)}).`
        }
        case 'pr_close':
          await this.#d.github.setPullRequestState(repository, pull!.number, 'closed')
          github('close')
          return `Pull request #${pull!.number} is closed.`
        case 'pr_reopen':
          await this.#d.github.setPullRequestState(repository, pull!.number, 'open')
          github('reopen')
          return `Pull request #${pull!.number} is open again.`
        case 'task_cancel': {
          const live = this.#d.state.live().find((attempt) => attempt.taskId === taskId)
          if (live) await this.#stopAttempt(live, 'the task was canceled')
          await this.#d.board.tasks.cancel(taskId, 'Canceled on request in the thread.')
          return 'The task is canceled.'
        }
        case 'task_retry':
          this.#d.state.addFollowup({ id: randomUUID(), taskId, text: 'Do the task again from where its branch is.', createdAt: this.#d.now() })
          await this.#reopenForFollowups()
          this.wake('request')
          return 'The task starts again with a new worker.'
        default:
          return `${action.name} does not apply here.`
      }
    } catch (error) {
      this.#d.log({ event: 'thread_action_failed', task: taskId, action: action.name, message: (error as Error).message })
      this.#emit({ kind: 'fault', component: action.name.startsWith('pr_') ? 'github' : 'board', code: errorCode(error), task: taskId })
      return `${action.name.replace('_', ' ')} failed: ${(error as Error).message.slice(0, 300)}`
    }
  }

  /**
   * Work a person asked for: to the running worker's Pi when one runs, otherwise a follow-up
   * request that a new attempt of the reopened task does.
   */
  async #threadWork(taskId: string, text: string, mode: 'steer' | 'follow_up', messageId: string): Promise<{ work: 'worker' | 'followup'; text: string }> {
    const live = this.#d.state.live().find((attempt) => attempt.taskId === taskId)
    if (live && ['claimed', 'launching', 'awaiting_contact', 'running', 'waiting_answer'].includes(live.state)) {
      const now = this.#d.now()
      const attached = attachReferences(text, await this.#readReferences(text), {
        maxCharacters: 32_000, at: new Date(now),
        fits: (full) => fitsCommand(envelope('instruct', live.taskId, live.channel, { round: live.round, text: full, mode }, now)),
      })
      const command = envelope('instruct', live.taskId, live.channel, { round: live.round, text: attached.text, mode }, now)
      this.#instructions.set(command.id, { taskId, text })
      await this.#send(live, command)
      const sent = mode === 'steer' ? 'Sent to the worker, for the work it does now.' : 'Sent to the worker, for after its current work.'
      return { work: 'worker', text: [sent, describeOutcomes(attached.outcomes)].filter(Boolean).join(' ') }
    }
    this.#d.state.addFollowup({ id: `thread-${messageId}`, taskId, text, createdAt: this.#d.now() })
    if (live) return { work: 'followup', text: 'The worker is finishing its round; the request goes to a new attempt after it.' }
    await this.#reopenForFollowups()
    this.wake('request')
    return { work: 'followup', text: 'The task is open again; a worker takes the request.' }
  }

  /** Tasks with follow-up requests and no live attempt are made ready again, so admission starts them. */
  async #reopenForFollowups(): Promise<void> {
    const tasks = new Set(this.#d.state.pendingFollowups().map((request) => request.taskId))
    const live = new Set(this.#d.state.live().map((attempt) => attempt.taskId))
    for (const taskId of tasks) {
      if (live.has(taskId)) continue
      try {
        const { message } = await this.#d.board.thread(taskId)
        const state = message.task?.state
        if (state === 'completed' || state === 'failed' || state === 'canceled') await this.#d.board.tasks.reopen(taskId)
        else if (state === 'blocked') await this.#d.board.tasks.unblock(taskId)
      } catch (error) {
        this.#d.log({ event: 'followup_reopen_failed', task: taskId, message: (error as Error).message })
      }
    }
  }

  // --- live attempts: lease, token, watchdog --------------------------------

  #leaseDue(attempt: AttemptRecord): number {
    const renewed = this.#leaseRenewedAt.get(attempt.attemptId) ?? attempt.createdAt
    return renewed + (this.#d.config.board.leaseSeconds * 1000) / 3
  }

  #tokenDue(attempt: AttemptRecord): number {
    return (attempt.workerTokenExp - this.#d.config.tokens.workerTtlSeconds / 2) * 1000
  }

  #watchdogDue(attempt: AttemptRecord): number | null {
    const w = this.#d.config.watchdog
    const wall = attempt.createdAt + this.#d.config.limits.attemptWallMinutes * 60_000
    switch (attempt.state) {
      case 'awaiting_contact': return Math.min((attempt.launchedAt ?? attempt.createdAt) + w.contactTimeoutSeconds * 1000, wall)
      case 'running': return Math.min((attempt.lastContactAt ?? attempt.createdAt) + w.heartbeatSeconds * w.missedHeartbeats * 1000, wall)
      case 'waiting_answer': return Math.min((attempt.questionAt ?? attempt.createdAt) + w.questionWaitSeconds * 1000, wall)
      case 'stopping': return (attempt.stopSentAt ?? attempt.createdAt) + w.stopGraceSeconds * 1000
      default: return null
    }
  }

  async #maintain(attempt: AttemptRecord, now: number): Promise<void> {
    if (now >= this.#leaseDue(attempt)) {
      try {
        await this.#held(attempt).renew(this.#d.config.board.leaseSeconds)
        this.#leaseRenewedAt.set(attempt.attemptId, now)
        this.#emit({ kind: 'board', action: 'renew', task: attempt.taskId, channel: attempt.channel })
      } catch (error) {
        if (error instanceof BoardError && (error.code === 'claim_lost' || error.status === 409)) {
          await this.#stopAttempt(attempt, 'the board claim was lost')
          this.#transition(attempt, { state: 'settled', outcome: 'claim_lost' }, 'claim lost')
          this.#unsubscribe(attempt)
          return
        }
        this.#d.log({ event: 'lease_renew_failed', task: attempt.taskId, message: (error as Error).message })
      }
    }
    if (['awaiting_contact', 'running', 'waiting_answer', 'deciding', 'stopping'].includes(attempt.state) && now >= this.#tokenDue(attempt)) {
      const { token, exp } = this.#d.relay.token(attempt.channel, 'worker', this.#d.config.tokens.workerTtlSeconds)
      await this.#send(attempt, envelope('renew', attempt.taskId, attempt.channel, { token, exp }, now))
      this.#transition(attempt, { workerTokenExp: exp })
    }
    if (attempt.state === 'waiting_answer') await this.#checkAnswer(attempt)
    const due = this.#watchdogDue(attempt)
    if (due !== null && now >= due) {
      if (attempt.state === 'stopping') await this.#lost(attempt, 'no result after the stop command')
      else await this.#stopAttempt(attempt, attempt.state === 'awaiting_contact' ? 'the worker never made contact' : attempt.state === 'waiting_answer' ? 'no answer to the worker question in time' : 'the worker went silent or ran out of time')
    }
  }

  #scheduleTimer(): void {
    clearTimeout(this.#timer)
    if (this.#stopped) return
    let next = Infinity
    for (const attempt of this.#d.state.live()) {
      next = Math.min(next, this.#leaseDue(attempt), this.#tokenDue(attempt), this.#watchdogDue(attempt) ?? Infinity)
      if (attempt.state === 'waiting_answer') next = Math.min(next, this.#d.now() + 30_000)
    }
    if (next === Infinity) return
    this.#timer = setTimeout(() => this.wake('timer'), Math.max(next - this.#d.now(), 100))
    this.#timer.unref?.()
  }

  async #stopAttempt(attempt: AttemptRecord, reason: string): Promise<void> {
    if (attempt.state === 'stopping') return
    await this.#send(attempt, envelope('stop', attempt.taskId, attempt.channel, { reason, send_bundle: true }, this.#d.now()))
    this.#transition(attempt, { state: 'stopping', stopSentAt: this.#d.now() }, reason)
  }

  async #lost(attempt: AttemptRecord, reason: string): Promise<void> {
    const retry = attempt.attemptNo < this.#d.config.limits.attemptsPerTask
    try {
      if (retry) await this.#settle(attempt, 'release', () => this.#held(attempt).release())
      else await this.#settle(attempt, 'fail', () => this.#held(attempt).fail(`Attempt ${attempt.attemptNo} lost: ${reason}`))
    } catch (error) {
      this.#d.log({ event: 'settle_failed', task: attempt.taskId, message: (error as Error).message })
    }
    await this.#reply(attempt.taskId, `Orchestrator: attempt ${attempt.attemptNo} lost (${reason}). ${retry ? 'The task is ready for a new attempt.' : 'No attempts remain; the task failed.'}`)
    if (!retry) await this.#ruleReview(attempt, `No attempts remain: ${reason}.`)
    this.#transition(attempt, { state: 'settled', outcome: 'lost' }, reason)
    this.#unsubscribe(attempt)
  }

  #unsubscribe(attempt: AttemptRecord): void {
    this.#subscriptions.get(attempt.channel)?.close()
    this.#subscriptions.delete(attempt.channel)
    this.#leaseRenewedAt.delete(attempt.attemptId)
    rmSync(this.#bundleDirectory(attempt), { recursive: true, force: true })
  }

  // --- admission and start --------------------------------------------------

  async #admit(now: number, pauseEpoch: number): Promise<void> {
    const { admission } = this.#d.config
    let live = this.#d.state.live()
    const page = await this.#d.board.tasks.list({ state: 'ready' })
    for (const summary of page.tasks) if (summary.message.labels[PLAN_LABEL] === 'planning') this.#startPlan(summary.message)
    if (live.length >= admission.liveAttempts) return
    const candidates = page.tasks
      .map((summary) => summary.message)
      .filter((message) => !live.some((attempt) => attempt.taskId === message.id) && !message.labels[ATTENTION_LABEL] && !message.labels[PLAN_LABEL])
      .sort((a, b) => (PRIORITY[a.task?.priority ?? 'normal']! - PRIORITY[b.task?.priority ?? 'normal']!) || Number(a.id) - Number(b.id))
    for (const message of candidates) {
      if (live.length >= admission.liveAttempts) return
      if (live.filter((attempt) => attempt.boardChannel === message.channel).length >= admission.perChannel) continue
      const plan = await this.#plan(message)
      if (!plan) continue
      if (live.filter((attempt) => attempt.repository === plan.repository).length >= admission.perRepository) continue
      await this.#startAttempt(message, plan, now, pauseEpoch)
      live = this.#d.state.live()
    }
  }

  async #skip(message: MessageView, reason: string): Promise<null> {
    const key = `${message.id}:${reason}`
    if (!this.#skipped.has(key)) {
      this.#skipped.add(key)
      await this.#reply(message.id, `Orchestrator: not started. ${reason}`)
    }
    return null
  }

  async #plan(message: MessageView): Promise<{ repository: string; url: string; routes: PartyRoute[] } | null> {
    const page = await this.#d.board.channels({ prefix: message.channel, limit: 100 })
    const settings = page.channels.find((channel) => channel.path === message.channel)?.settings ?? null
    // A channel that links no repository works in its own local repository on this host.
    const repository = settings?.repository ? repositoryName(settings.repository) : localRepository(message.channel)
    if (!repository) return this.#skip(message, `The repository of #${message.channel} is not a github.com repository.`)
    const party = this.#d.routes()
    const byKey = new Map(party.map((route) => [`${route.provider}/${route.model}`, route]))
    const routes = !settings || settings.routes.length === 0
      ? party
      : settings.routes.filter((route) => route.enabled && byKey.has(route.key)).map((route) => byKey.get(route.key)!)
    if (routes.length === 0) return this.#skip(message, `Channel #${message.channel} enables no model route of the party.`)
    // Each follow-up request gives the task its attempts again.
    const since = this.#d.state.lastFollowupAt(message.id)
    const attempts = this.#d.state.forTask(message.id).filter((attempt) => since === null || attempt.createdAt > since).length
    if (attempts >= this.#d.config.limits.attemptsPerTask) return this.#skip(message, `All ${attempts} attempts are used.`)
    return { repository, url: settings?.repository || repository, routes }
  }

  async #startAttempt(message: MessageView, plan: { repository: string; url: string; routes: PartyRoute[] }, now: number, pauseEpoch: number): Promise<void> {
    const { config } = this.#d
    const followups = this.#d.state.pendingFollowups(message.id)
    const previous = this.#d.state.forTask(message.id).at(-1) ?? null
    let baseRef: string
    let baseCommit: string | null
    let branch = previous?.branch ?? `claude/task-${message.id}`
    /** A follow-up that goes on from the work of the previous attempt can resume its cloud session. */
    let continues = false
    try {
      if (isLocalRepository(plan.repository)) {
        baseRef = LOCAL_BRANCH
        baseCommit = followups.length && previous
          ? await this.#d.git.localFollowupBase(plan.repository, previous.branch)
          : await this.#d.git.localHead(plan.repository)
        continues = followups.length > 0 && previous !== null
      } else {
        baseRef = await this.#d.github.defaultBranch(plan.repository)
        baseCommit = await this.#d.github.branchHead(plan.repository, baseRef)
        if (followups.length && previous) {
          // An open pull request takes the follow-up on its branch; after a merge or a close, new work goes on a new branch.
          const pull = await this.#d.github.findPullRequest(plan.repository, previous.branch)
          if (pull?.state === 'open') {
            baseCommit = await this.#d.github.branchHead(plan.repository, previous.branch) ?? baseCommit
            continues = true
          } else if (pull) {
            branch = `claude/task-${message.id}-${this.#d.state.forTask(message.id).length + 1}`
          }
        }
      }
    } catch (error) {
      this.#d.log({ event: 'github_read_failed', task: message.id, message: (error as Error).message })
      this.#emit({ kind: 'fault', component: 'github', code: errorCode(error), task: message.id })
      return
    }
    if (!baseCommit) return
    const plainBrief = followups.length ? followupBrief(message.text, followups.map((request) => request.text)) : message.text
    const references = await this.#readReferences(plainBrief)
    // GitHub did not answer: the task waits for the next tick, as for the reads above.
    if (references.some((read) => 'error' in read && read.transient)) {
      this.#emit({ kind: 'fault', component: 'github', code: 'reference_read_failed', task: message.id })
      return
    }
    let claim: Awaited<ReturnType<Board['tasks']['claim']>>
    try {
      claim = await this.#d.board.tasks.claim(message.id, { lease: config.board.leaseSeconds })
    } catch (error) {
      if (error instanceof BoardError && error.status === 409) return
      throw error
    }
    if (!claim) return
    const attemptNo = this.#d.state.forTask(message.id).length + 1
    const channel = `task-${message.id}-a${attemptNo}-${randomBytes(4).toString('hex')}`
    const worker = this.#d.relay.token(channel, 'worker', config.tokens.workerTtlSeconds)
    const attempt: AttemptRecord = {
      attemptId: randomUUID(), taskId: message.id, attemptNo, channel, boardChannel: message.channel, repository: plan.repository,
      branch, baseCommit, state: 'claimed', round: 1, claimEpoch: claim.epoch, claimToken: claim.token, session: null,
      createdAt: now, launchedAt: null, lastContactAt: null, workerTokenExp: worker.exp, stopSentAt: null,
      telemetrySeq: 0, costUsd: 0, questionId: null, questionAt: null, outcome: null, prUrl: null,
    }
    this.#d.state.insert(attempt)
    if (followups.length) this.#d.state.takeFollowups(followups.map((request) => request.id), attempt.attemptId)
    this.#leaseRenewedAt.set(attempt.attemptId, now)
    this.#emit({ kind: 'attempt', attempt: attempt.attemptId, task: attempt.taskId, channel, state: 'claimed' })
    this.#emit({ kind: 'board', action: 'claim', task: attempt.taskId, channel })
    this.#d.log({ event: 'attempt_state', attempt: attempt.attemptId, task: attempt.taskId, channel, state: 'claimed' })

    const startOf = (brief: string): StartData => ({
      task_id: message.id, attempt: attemptNo, round: 1,
      title: brief.split('\n').find((line) => line.trim())?.trim().slice(0, 120) ?? `Task ${message.id}`,
      brief, brief_sha256: sha256(brief),
      repository: { url: plan.url, base_ref: baseRef, base_commit: baseCommit },
      branch,
      limits: { max_seconds: config.worker.maxSeconds, idle_seconds: config.worker.idleSeconds, question_wait_seconds: config.watchdog.questionWaitSeconds },
      model: { pi_model: config.worker.piModel, fallback_tiers: workerRoutes(plan.routes) },
      checks: config.worker.checks.map((check) => ({ name: check.name, command: check.command, timeout_seconds: check.timeoutSeconds })),
      telemetry: { heartbeat_seconds: config.watchdog.heartbeatSeconds, progress_mode: config.worker.progressMode },
      credentials: Object.keys(workerEnvironment(plan.routes)).length > 0,
    })
    const attached = attachReferences(plainBrief, references, {
      maxCharacters: 40_000, at: new Date(now), fits: (full) => fitsCommand(envelope('start', message.id, channel, startOf(full), now)),
    })
    const brief = attached.text
    const startCommand = envelope('start', message.id, channel, startOf(brief), now)
    if (!fitsCommand(startCommand)) {
      await this.#held(attempt).block('The brief is too large for one start command (60 KiB).', { kind: 'needs_input' })
      this.#transition(attempt, { state: 'settled', outcome: 'brief_too_large' })
      return
    }
    // The relay buffers the start command, so the worker finds it whenever it connects.
    await this.#send(attempt, startCommand)

    const key = launchKey({ repo: plan.repository, account: config.boardProfile, workId: message.id, round: attemptNo, attemptId: attempt.attemptId })
    const binding: Binding = {
      kind: 'implement', envelopeRef: channel, repo: plan.repository, account: config.boardProfile, briefRef: `task-${message.id}`,
      briefDigest: sha256(brief), generation: attemptNo, epoch: pauseEpoch, requestDigest: sha256(JSON.stringify(startCommand)), createdAt: now,
    }
    const prompt = workerPrompt({
      taskId: message.id, attemptNo, journalKey: key, relayUrl: config.relay.url, channel, token: worker.token, tokenExp: worker.exp,
      protocolPath: config.worker.protocolPath, contactTimeoutSeconds: config.watchdog.contactTimeoutSeconds,
    })
    this.#transition(attempt, { state: 'launching' })
    const launchDirectory = join(config.stateDirectory, 'launch', attempt.attemptId)
    try {
      await this.#d.git.prepareLaunchDirectory(plan.repository, baseCommit, launchDirectory, this.#d.workerFiles())
    } catch (error) {
      await this.#held(attempt).release().catch(() => undefined)
      await this.#reply(message.id, `Orchestrator: attempt ${attemptNo} not started. The launch directory failed: ${(error as Error).message}`)
      this.#transition(attempt, { state: 'settled', outcome: 'launch_preparation_failed' }, (error as Error).message)
      return
    }
    const resumed = continues && previous?.session && this.#d.resume ? previous.session : null
    const provider = resumed ? this.#d.resume!(resumed, prompt, launchDirectory) : this.#d.provider(prompt, launchDirectory)
    const result = await launch({ journal: this.#d.journal, provider, control: this.#control(), key, binding })
      .finally(() => rmSync(launchDirectory, { recursive: true, force: true }))
    this.#emit({ kind: 'launch', task: attempt.taskId, channel, outcome: 'ok' in result ? 'journal_unreadable' : result.status })
    if ('ok' in result) {
      await this.#markUncertain(attempt, `launch journal unreadable (${result.reason})`)
      return
    }
    if (result.status === 'launched' || result.status === 'adopted' || result.status === 'reattached') {
      this.#transition(attempt, { state: 'awaiting_contact', session: result.session ?? null, launchedAt: this.#d.now() })
      await this.#reply(message.id, `Orchestrator: attempt ${attemptNo} started${followups.length ? ` for ${followups.length === 1 ? 'the follow-up request' : `${followups.length} follow-up requests`}` : ''}. Session ${result.session}${resumed ? ' (resumed)' : ''}, branch ${branch} in ${plan.repository}, routes ${plan.routes.map((route) => route.label).join(', ')}.${attached.outcomes.size ? ` ${describeOutcomes(attached.outcomes)}` : ''}`)
      this.#subscribe(attempt)
      return
    }
    if (result.status === 'uncertain') return this.#markUncertain(attempt, `launch result unknown (${result.reason ?? 'no session id'})`)
    // Refused (board paused) or abandoned: give the task back.
    await this.#held(attempt).release().catch(() => undefined)
    this.#transition(attempt, { state: 'settled', outcome: `launch_${result.status}` }, result.reason)
  }

  #control() {
    return {
      epoch: async (): Promise<number | 'unknown'> => {
        const status = await this.#d.board.status()
        return status.paused ? 'unknown' : status.pauseEpoch
      },
    }
  }

  async #markUncertain(attempt: AttemptRecord, reason: string): Promise<void> {
    this.#transition(attempt, { state: 'uncertain', outcome: reason }, reason)
    await this.#settle(attempt, 'block', () => this.#held(attempt).block(`Orchestrator: ${reason}. Check the cloud sessions before the task is started again; it is never relaunched automatically.`, { kind: 'needs_input' })).catch(() => undefined)
  }

  // --- telemetry ------------------------------------------------------------

  #subscribe(attempt: AttemptRecord): void {
    if (this.#subscriptions.has(attempt.channel)) return
    const subscription = this.#d.relay.subscribe(attempt.channel, attempt.telemetrySeq, async (event) => {
      await this.#serial(() => this.#onTelemetry(attempt.attemptId, event.seq, event.body))
    }, (status) => {
      this.#d.log({ event: 'telemetry_refused', channel: attempt.channel, status })
      this.#emit({ kind: 'fault', component: 'relay', code: `status_${status}`, task: attempt.taskId, channel: attempt.channel })
    })
    this.#subscriptions.set(attempt.channel, subscription)
  }

  /** Seals Pi's provider variables for the worker's public key and sends them. */
  async #sendCredentials(attempt: AttemptRecord, publicKey: string): Promise<void> {
    const environment = workerEnvironment(this.#d.routes())
    if (Object.keys(environment).length === 0) return
    this.#sealedFor.set(attempt.attemptId, publicKey)
    await this.#send(attempt, envelope('credentials', attempt.taskId, attempt.channel, seal(publicKey, environment, attempt.channel), this.#d.now()))
    this.#d.log({ event: 'credentials_sent', task: attempt.taskId, channel: attempt.channel, names: Object.keys(environment).sort() })
  }

  async #onTelemetry(attemptId: string, seq: number, body: unknown): Promise<void> {
    const attempt = this.#d.state.get(attemptId)
    if (!attempt || !LIVE_STATES.includes(attempt.state) || seq <= attempt.telemetrySeq) return
    const parsed = parseTelemetry(body)
    // Before the start command arrives, the worker does not know its task and names it `unknown`.
    const task = parsed.ok && (parsed.message.task === attempt.taskId || ((parsed.message.type === 'heartbeat' || parsed.message.type === 'phase') && parsed.message.task === 'unknown'))
    const valid = parsed.ok && task && parsed.message.channel === attempt.channel
    const fresh = valid && this.#d.state.markSeen(attempt.channel, parsed.message.id)
    this.#transition(attempt, { telemetrySeq: seq })
    if (!valid) {
      const faults = (this.#faults.get(attemptId) ?? 0) + 1
      this.#faults.set(attemptId, faults)
      this.#d.log({ event: 'protocol_fault', channel: attempt.channel, error: parsed.ok ? 'wrong task or channel' : parsed.error })
      this.#emit({ kind: 'fault', component: 'worker', code: 'protocol_fault', task: attempt.taskId, channel: attempt.channel })
      if (faults >= MAX_FAULTS) await this.#stopAttempt(attempt, 'too many invalid telemetry messages')
      return
    }
    if (!fresh) return
    const message = parsed.message
    const now = this.#d.now()
    this.#emit({ kind: 'telemetry', channel: attempt.channel, task: attempt.taskId, type: message.type, bytes: JSON.stringify(body).length, relay_seq: seq })
    this.#transition(attempt, { lastContactAt: now, ...(attempt.state === 'awaiting_contact' ? { state: 'running' } : {}) })
    switch (message.type) {
      case 'heartbeat': {
        const { state, round, elapsed_seconds, pi_alive, public_key } = message.data
        this.#d.monitor?.heartbeat(attempt.attemptId, { state, round, elapsed_seconds, pi_alive })
        if (public_key && this.#sealedFor.get(attempt.attemptId) !== public_key) await this.#sendCredentials(attempt, public_key)
        return
      }
      case 'phase': return this.#onPhase(attempt, message.data)
      case 'progress': return this.#onProgress(attempt, message, now)
      case 'question': return this.#onQuestion(attempt, message, now)
      case 'bundle_part': return this.#onBundlePart(attempt, message.data)
      case 'result': return this.#onResult(attempt, message.data)
    }
  }

  async #onPhase(attempt: AttemptRecord, data: PhaseData): Promise<void> {
    const { phase, round, detail, duration_seconds } = data
    const text = detail === undefined ? undefined : workerText(detail, 300)
    this.#d.monitor?.phase(attempt.attemptId, { phase, round, ...(text === undefined ? {} : { detail: text }), ...(duration_seconds === undefined ? {} : { duration_seconds }) })
    this.#emit({ kind: 'phase', task: attempt.taskId, channel: attempt.channel, phase, round, ...(duration_seconds === undefined ? {} : { duration_seconds }) })
    this.#d.log({ event: 'worker_phase', task: attempt.taskId, channel: attempt.channel, phase, round, ...(duration_seconds === undefined ? {} : { duration_seconds }) })
    if (phase === 'instruction_received' && detail) this.#instructions.delete(detail)
    if (phase === 'instruction_dropped' && detail) {
      const instruction = this.#instructions.get(detail)
      this.#instructions.delete(detail)
      if (instruction) this.#d.state.addFollowup({ id: `instruction-${detail}`, taskId: instruction.taskId, text: instruction.text, createdAt: this.#d.now() })
    }
    if (phase === 'setup_failed' && attempt.state !== 'stopping') await this.#lost(attempt, `the worker setup failed${text ? `: ${text}` : ''}`)
  }

  async #onProgress(attempt: AttemptRecord, message: Extract<Telemetry, { type: 'progress' }>, now: number): Promise<void> {
    this.#d.monitor?.progress(attempt.attemptId, message.data.items.map((item) => item.kind))
    const entry = this.#report(attempt, message.data.round)
    if (!entry.report.add(message.data.items.map((item) => ({ ...item, text: workerText(item.text, 1_000) })))) return
    if (entry.report.messageId && now - entry.editedAt < REPORT_EDIT_MS) return
    await this.#publishReport(attempt, entry, now)
  }

  /** The reply of the attempt's round `round`; a new round starts a new reply. */
  #report(attempt: AttemptRecord, round: number): { report: RoundReport; editedAt: number } {
    const current = this.#reports.get(attempt.attemptId)
    if (current && current.report.round === round) return current
    const entry = { report: new RoundReport(attempt.taskId, attempt.attemptNo, round), editedAt: 0 }
    this.#reports.set(attempt.attemptId, entry)
    return entry
  }

  /** Posts the round's reply, or edits it with what came since. */
  async #publishReport(attempt: AttemptRecord, entry: { report: RoundReport; editedAt: number }, now: number): Promise<void> {
    const { report } = entry
    entry.editedAt = now
    try {
      if (report.messageId) {
        await this.#d.board.edit(report.messageId, report.text())
      } else {
        report.messageId = (await this.#d.board.reply(attempt.taskId, report.text())).id
      }
      this.#emit({ kind: 'board', action: 'reply', task: attempt.taskId })
    } catch (error) {
      this.#d.log({ event: 'board_reply_failed', task: attempt.taskId, message: (error as Error).message })
      this.#emit({ kind: 'fault', component: 'board', code: errorCode(error), task: attempt.taskId })
    }
  }

  async #onQuestion(attempt: AttemptRecord, message: Extract<Telemetry, { type: 'question' }>, now: number): Promise<void> {
    if (attempt.state === 'stopping') return
    const options = message.data.options?.length ? `\nOptions: ${message.data.options.map((option) => workerText(option, 200)).join(' | ')}` : ''
    await this.#reply(attempt.taskId, `Worker question ${message.data.question_id}: ${workerText(message.data.text)}${options}\nReply in this thread; the first reply from a person is sent to the worker as the answer.`)
    this.#transition(attempt, { state: 'waiting_answer', questionId: message.data.question_id, questionAt: now })
  }

  /** The GitHub issues and pull requests a text names, read with the orchestrator's token. */
  async #readReferences(text: string): Promise<ReferenceRead[]> {
    const references = findReferences(text)
    if (references.length === 0) return []
    const reads = await readReferences(this.#d.github, references)
    for (const read of reads) if ('error' in read) this.#d.log({ event: 'github_reference_unreadable', reference: `${read.reference.repository}#${read.reference.number}`, message: read.error })
    return reads
  }

  async #checkAnswer(attempt: AttemptRecord): Promise<void> {
    if (!attempt.questionId || attempt.questionAt === null) return
    const thread = await this.#d.board.thread(attempt.taskId)
    const answer = thread.replies.find((reply) =>
      reply.by.actor !== this.#actor && reply.by.principal !== this.#actor && Date.parse(reply.createdAt) > attempt.questionAt!)
    if (!answer) return
    const now = this.#d.now()
    const questionId = attempt.questionId
    const attached = attachReferences(answer.text.slice(0, 8_000), await this.#readReferences(answer.text), {
      maxCharacters: 8_000, at: new Date(now),
      fits: (full) => fitsCommand(envelope('answer', attempt.taskId, attempt.channel, { question_id: questionId, text: full }, now)),
    })
    await this.#send(attempt, envelope('answer', attempt.taskId, attempt.channel, { question_id: questionId, text: attached.text }, now))
    if (attached.outcomes.size) await this.#reply(attempt.taskId, `Orchestrator: the answer is sent to the worker. ${describeOutcomes(attached.outcomes)}`)
    this.#transition(attempt, { state: 'running', questionId: null, questionAt: null, lastContactAt: this.#d.now() })
  }

  #bundleDirectory(attempt: AttemptRecord, round?: number): string {
    const directory = join(this.#d.config.stateDirectory, 'bundles', attempt.attemptId)
    return round === undefined ? directory : join(directory, `round_${round}`)
  }

  /** Stores one bundle part on disk, so parts survive a restart of the orchestrator. */
  async #onBundlePart(attempt: AttemptRecord, part: BundlePartData): Promise<void> {
    if (part.count > MAX_BUNDLE_PARTS || part.index >= part.count) {
      this.#d.log({ event: 'protocol_fault', channel: attempt.channel, error: `bundle part ${part.index}/${part.count} refused` })
      return
    }
    const directory = this.#bundleDirectory(attempt, part.round)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(join(directory, `part_${part.index}`), part.data, { mode: 0o600 })
  }

  /** Joins the round's parts into one bundle file; null when a part is missing or the digest differs. */
  #assembleBundle(attempt: AttemptRecord, result: ResultData): string | null {
    if (!result.bundle) return null
    const directory = this.#bundleDirectory(attempt, result.round)
    try {
      const parts: Buffer[] = []
      for (let index = 0; index < result.bundle.parts; index++) parts.push(Buffer.from(readFileSync(join(directory, `part_${index}`), 'utf8'), 'base64'))
      const bundle = Buffer.concat(parts)
      if (bundle.length !== result.bundle.bytes || createHash('sha256').update(bundle).digest('hex') !== result.bundle.sha256) return null
      const file = join(directory, 'commits.bundle')
      writeFileSync(file, bundle, { mode: 0o600 })
      return file
    } catch {
      return null
    }
  }

  async #onResult(attempt: AttemptRecord, result: ResultData): Promise<void> {
    const wasStopping = attempt.state === 'stopping'
    this.#transition(attempt, { state: 'deciding', costUsd: attempt.costUsd + result.cost_usd })
    try {
      this.#d.usage?.recordRound(attempt, result, this.#d.now())
    } catch (error) {
      this.#d.log({ event: 'ledger_write_failed', task: attempt.taskId, message: (error as Error).message })
      this.#emit({ kind: 'fault', component: 'ledger', code: errorCode(error), task: attempt.taskId, channel: attempt.channel })
    }
    this.#emit({
      kind: 'usage', task: attempt.taskId, channel: attempt.channel, round: result.round, models: result.models.length,
      providers: [...new Set(result.models.map((row) => row.provider))],
      input_tokens: result.models.reduce((sum, row) => sum + row.input_tokens, 0),
      output_tokens: result.models.reduce((sum, row) => sum + row.output_tokens, 0),
      cost_usd: result.cost_usd,
    })
    const entry = this.#report(attempt, result.round)
    entry.report.finish(result, workerText)
    await this.#publishReport(attempt, entry, this.#d.now())
    const bundleFile = this.#assembleBundle(attempt, result)
    const task = await this.#d.board.thread(attempt.taskId).then((thread) => thread.message).catch(() => null)
    const input = {
      task: { id: attempt.taskId, brief: task?.text ?? '', channel: attempt.boardChannel },
      attempt: { no: attempt.attemptNo, round: attempt.round, costUsd: attempt.costUsd, wallMs: this.#d.now() - attempt.createdAt },
      result, bundleReceived: bundleFile !== null,
    }
    const taskCost = this.#d.state.forTask(attempt.taskId).reduce((sum, row) => sum + row.costUsd, 0)
    let step: NextStep = await this.#d.policy.decide(input).catch((error: unknown) => ({ kind: 'hold', question: `The next-step policy failed: ${(error as Error).message}` }) as NextStep)
    step = limitStep(step, input, {
      roundsPerAttempt: this.#d.config.limits.roundsPerAttempt, attemptsPerTask: this.#d.config.limits.attemptsPerTask,
      attemptWallMs: this.#d.config.limits.attemptWallMinutes * 60_000, taskBudgetUsd: this.#d.config.limits.taskBudgetUsd, taskCostUsd: taskCost,
    })
    if (wasStopping && step.kind === 'instruct') step = { kind: 'retry', reason: 'the attempt was stopping' }
    const limits = {
      roundsPerAttempt: this.#d.config.limits.roundsPerAttempt, attemptsPerTask: this.#d.config.limits.attemptsPerTask,
      attemptWallMs: this.#d.config.limits.attemptWallMinutes * 60_000, taskBudgetUsd: this.#d.config.limits.taskBudgetUsd, taskCost,
    }
    const failingChecks = result.checks.some((check) => check.exit_code !== 0)
    const decidable = !wasStopping && this.#d.decider?.active === true && result.exit_reason === 'completed' &&
      (step.kind === 'publish' || step.kind === 'complete' || (step.kind === 'instruct' && failingChecks))
    if (!decidable) {
      this.#d.log({ event: 'decision', task: attempt.taskId, attempt: attempt.attemptId, step: step.kind })
      return this.#apply(attempt, step, result, bundleFile)
    }
    const depth = Number(task?.labels[FOLLOWUP_DEPTH_LABEL] ?? 0) || 0
    const decisionStep = (model: 'kev' | 'claude') => {
      this.#d.monitor?.deciding(attempt.attemptId, model)
      this.#emit({ kind: 'decision_step', task: attempt.taskId, channel: attempt.channel, model })
    }
    let decision = await this.#d.decider!.decide({
      task: { id: attempt.taskId, channel: attempt.boardChannel, brief: task?.text ?? '' },
      depth, roundsLeft: Math.max(0, this.#d.config.limits.roundsPerAttempt - attempt.round),
      result: {
        exitReason: result.exit_reason, summary: result.summary, changes: result.diff_stat,
        checks: result.checks.map((check) => ({ name: check.name, passed: check.exit_code === 0, outputTail: check.output_tail })),
      },
    }, decisionStep).finally(() => this.#d.monitor?.deciding(attempt.attemptId, null))
    this.#d.log({ event: 'final_decision', task: attempt.taskId, attempt: attempt.attemptId, label: decision.label, decided_by: decision.decidedBy, kev: decision.kev })
    this.#modelDecided.add(attempt.attemptId)
    try {
      if (decision.label === 'RETRY') {
        const next = limitStep({ kind: 'instruct', text: decision.correction! }, input, { ...limits, taskCostUsd: limits.taskCost })
        if (next.kind === 'fail') decision = { ...decision, label: 'REVIEW', decidedBy: 'rules', reason: `${decision.reason} ${next.reason}.` }
        else {
          await this.#recordDecision(attempt, decision)
          return await this.#apply(attempt, next, result, bundleFile)
        }
      }
      if (decision.label === 'REVIEW') {
        await this.#recordDecision(attempt, decision)
        return await this.#review(attempt, result, bundleFile, decision.reason)
      }
      await this.#apply(attempt, step, result, bundleFile)
      const done = this.#d.state.get(attempt.attemptId)
      const created = decision.label === 'FOLLOWUP' && done?.outcome && ['published', 'completed', 'merged'].includes(done.outcome)
        ? await this.#createFollowups(attempt, decision, depth) : []
      await this.#recordDecision(attempt, decision, created)
    } finally {
      this.#modelDecided.delete(attempt.attemptId)
    }
  }

  /** Puts the decision on the task: its label, an accent block in the thread, and an operations event. */
  async #recordDecision(attempt: AttemptRecord, decision: FinalDecision, created: Array<{ id: string; title: string }> = []): Promise<void> {
    await this.#d.board.label(attempt.taskId, { set: { [DECISION_LABEL]: decision.label } })
      .catch((error: Error) => this.#d.log({ event: 'decision_label_failed', task: attempt.taskId, message: error.message }))
    try {
      await this.#d.board.reply(attempt.taskId, decisionText(attempt.taskId, decision, created))
      this.#emit({ kind: 'board', action: 'reply', task: attempt.taskId })
    } catch (error) {
      this.#d.log({ event: 'board_reply_failed', task: attempt.taskId, message: (error as Error).message })
    }
    this.#emit({ kind: 'decision', task: attempt.taskId, channel: attempt.channel, label: decision.label, decided_by: decision.decidedBy })
  }

  /** A REVIEW the rules reach on their own: a failure or a hold no model decided. */
  async #ruleReview(attempt: AttemptRecord, reason: string): Promise<void> {
    if (this.#modelDecided.has(attempt.attemptId)) return
    await this.#recordDecision(attempt, { label: 'REVIEW', decidedBy: 'rules', reason, kev: null })
  }

  /** The tasks a FOLLOWUP names, in the same channel, one generation deeper. */
  async #createFollowups(attempt: AttemptRecord, decision: FinalDecision, depth: number): Promise<Array<{ id: string; title: string }>> {
    const created: Array<{ id: string; title: string }> = []
    for (const followup of decision.followups ?? []) {
      try {
        const { task } = await this.#d.board.tasks.create(attempt.boardChannel, {
          text: `${followup.title}\n\n${followup.brief}\n\nFollow-up of #${attempt.taskId}.`,
          labels: { [FOLLOWUP_OF_LABEL]: attempt.taskId, [FOLLOWUP_DEPTH_LABEL]: String(depth + 1) },
        })
        created.push({ id: task.id, title: followup.title })
      } catch (error) {
        this.#d.log({ event: 'followup_create_failed', task: attempt.taskId, message: (error as Error).message })
      }
    }
    return created
  }

  /**
   * Holds the task for the owner. Work with changes is kept first: as a draft PR, or as the task
   * branch of the channel's local repository, which `main` does not take.
   */
  async #review(attempt: AttemptRecord, result: ResultData, bundleFile: string | null, reason: string): Promise<void> {
    let kept = ''
    if (result.diff_stat.files > 0 && bundleFile && result.head_commit && attempt.baseCommit) {
      try {
        if (isLocalRepository(attempt.repository)) {
          await this.#d.git.keepBundle(attempt.repository, { bundleFile, branch: attempt.branch, head: result.head_commit, base: attempt.baseCommit })
          kept = ` The work is on branch ${attempt.branch} of the channel repository.`
        } else {
          kept = ` Draft PR ${await this.#pushAndOpenPullRequest(attempt, result, bundleFile)}`
        }
      } catch (error) {
        kept = ` Keeping the work failed: ${(error as Error).message}`
      }
    }
    await this.#finishWorker(attempt, 'held for the owner')
    await this.#settle(attempt, 'block', () => this.#held(attempt).block(`Orchestrator: ${reason}${kept}`, { kind: 'needs_input' })).catch(() => undefined)
    this.#transition(attempt, { state: 'settled', outcome: 'held' }, reason)
    this.#unsubscribe(attempt)
  }

  async #apply(attempt: AttemptRecord, step: NextStep, result: ResultData, bundleFile: string | null = null): Promise<void> {
    const now = this.#d.now()
    switch (step.kind) {
      case 'instruct': {
        const round = attempt.round + 1
        await this.#send(attempt, envelope('instruct', attempt.taskId, attempt.channel, { round, text: step.text, mode: 'next_round' as const }, now))
        this.#transition(attempt, { state: 'running', round, lastContactAt: now })
        await this.#reply(attempt.taskId, `Orchestrator: round ${round} sent to the worker.`)
        return
      }
      case 'publish': return this.#publish(attempt, result, bundleFile)
      case 'complete': {
        await this.#finishWorker(attempt, 'the task is done')
        await this.#settle(attempt, 'complete', () => this.#held(attempt).complete(workerText(result.summary, 2_000))).catch(() => undefined)
        await this.#reply(attempt.taskId, 'Orchestrator: task completed; no change was needed.')
        this.#transition(attempt, { state: 'settled', outcome: 'completed' })
        this.#unsubscribe(attempt)
        return
      }
      case 'retry': {
        await this.#finishWorker(attempt, step.reason)
        await this.#lostOrRetry(attempt, step.reason)
        return
      }
      case 'fail': {
        await this.#finishWorker(attempt, step.reason)
        await this.#settle(attempt, 'fail', () => this.#held(attempt).fail(step.reason)).catch(() => undefined)
        await this.#reply(attempt.taskId, `Orchestrator: task failed. ${step.reason}`)
        await this.#ruleReview(attempt, `The task failed: ${step.reason}.`)
        this.#transition(attempt, { state: 'settled', outcome: 'failed' }, step.reason)
        this.#unsubscribe(attempt)
        return
      }
      case 'hold': {
        await this.#finishWorker(attempt, 'held for a person')
        await this.#settle(attempt, 'block', () => this.#held(attempt).block(`Orchestrator: ${step.question}`, { kind: 'needs_input' })).catch(() => undefined)
        await this.#ruleReview(attempt, step.question)
        this.#transition(attempt, { state: 'settled', outcome: 'held' }, step.question)
        this.#unsubscribe(attempt)
      }
    }
  }

  async #finishWorker(attempt: AttemptRecord, reason: string): Promise<void> {
    if (attempt.stopSentAt === null) {
      await this.#send(attempt, envelope('stop', attempt.taskId, attempt.channel, { reason, send_bundle: false }, this.#d.now()))
      this.#transition(attempt, { stopSentAt: this.#d.now() })
    }
  }

  async #lostOrRetry(attempt: AttemptRecord, reason: string): Promise<void> {
    if (attempt.attemptNo < this.#d.config.limits.attemptsPerTask) {
      await this.#settle(attempt, 'release', () => this.#held(attempt).release()).catch(() => undefined)
      await this.#reply(attempt.taskId, `Orchestrator: attempt ${attempt.attemptNo} ends (${reason}). A new attempt will start.`)
      this.#transition(attempt, { state: 'settled', outcome: 'retry' }, reason)
    } else {
      await this.#settle(attempt, 'fail', () => this.#held(attempt).fail(reason)).catch(() => undefined)
      await this.#reply(attempt.taskId, `Orchestrator: task failed. ${reason}`)
      await this.#ruleReview(attempt, `The task failed: ${reason}.`)
      this.#transition(attempt, { state: 'settled', outcome: 'failed' }, reason)
    }
    this.#unsubscribe(attempt)
  }

  /** Pushes the task branch from the bundle and opens its draft PR, or finds the open one; answers its URL. */
  async #pushAndOpenPullRequest(attempt: AttemptRecord, result: ResultData, bundleFile: string): Promise<string> {
    const { github } = this.#d
    await this.#d.git.publishBundle(attempt.repository, { bundleFile, branch: attempt.branch, head: result.head_commit!, base: attempt.baseCommit! })
    this.#emit({ kind: 'github', action: 'push', repository: attempt.repository, task: attempt.taskId, channel: attempt.channel })
    if (attempt.prUrl) return attempt.prUrl
    const existing = await github.findPullRequest(attempt.repository, attempt.branch)
    if (existing && existing.state === 'closed') throw new ClosedPullRequest(existing.url)
    const url = existing?.url ?? await github.openDraftPullRequest(attempt.repository, {
      branch: attempt.branch,
      base: await github.defaultBranch(attempt.repository),
      title: `Task ${attempt.taskId}: ${result.summary.split('\n')[0]?.slice(0, 80) ?? 'worker change'}`,
      body: `Board task #${attempt.taskId}, attempt ${attempt.attemptNo}, round ${result.round}.\n\nWorker report (untrusted text):\n\n${workerText(result.summary, 4_000)}`,
    })
    this.#transition(attempt, { prUrl: url })
    this.#emit({ kind: 'github', action: 'draft_pr', repository: attempt.repository, task: attempt.taskId, channel: attempt.channel })
    return url
  }

  /** The last step: push the worker's commits from the bundle, then open the draft PR. */
  async #publish(attempt: AttemptRecord, result: ResultData, bundleFile: string | null): Promise<void> {
    this.#transition(attempt, { state: 'publishing' })
    if (!bundleFile || !result.head_commit || !attempt.baseCommit) return this.#apply(attempt, { kind: 'retry', reason: 'no verified bundle to push' }, result)
    if (isLocalRepository(attempt.repository)) return this.#mergeLocal(attempt, result, bundleFile)
    try {
      const url = await this.#pushAndOpenPullRequest(attempt, result, bundleFile)
      await this.#finishWorker(attempt, 'published')
      await this.#settle(attempt, 'complete', () => this.#held(attempt).complete(url))
      await this.#reply(attempt.taskId, `Orchestrator: draft PR ${url}`)
      this.#transition(attempt, { state: 'settled', outcome: 'published' })
      this.#unsubscribe(attempt)
    } catch (error) {
      if (error instanceof ClosedPullRequest) {
        return this.#apply(attempt, { kind: 'hold', question: `A closed PR exists for ${attempt.branch}: ${error.url}. Decide whether to reopen it.` }, result)
      }
      this.#d.log({ event: 'publish_failed', task: attempt.taskId, message: (error as Error).message })
      this.#emit({ kind: 'fault', component: 'github', code: errorCode(error), task: attempt.taskId, channel: attempt.channel })
      this.#transition(attempt, { state: 'deciding' })
      await this.#apply(attempt, { kind: 'hold', question: `Publishing failed: ${(error as Error).message}` }, result)
    }
  }

  /** Merges the work into the channel's local repository and closes the task. */
  async #mergeLocal(attempt: AttemptRecord, result: ResultData, bundleFile: string): Promise<void> {
    try {
      const main = await this.#d.git.mergeBundle(attempt.repository, {
        bundleFile, branch: attempt.branch, head: result.head_commit!, base: attempt.baseCommit!,
        message: `Merge task ${attempt.taskId}: ${result.summary.split('\n')[0]?.slice(0, 80) ?? 'worker change'}`,
      })
      await this.#finishWorker(attempt, 'merged')
      await this.#settle(attempt, 'complete', () => this.#held(attempt).complete(`${workerText(result.summary, 2_000)}\n\n${LOCAL_BRANCH} ${main}`))
      await this.#reply(attempt.taskId, `Orchestrator: merged into ${LOCAL_BRANCH} of the channel repository at ${main.slice(0, 12)}.`)
      this.#transition(attempt, { state: 'settled', outcome: 'merged' })
      this.#unsubscribe(attempt)
    } catch (error) {
      this.#d.log({ event: 'merge_failed', task: attempt.taskId, message: (error as Error).message })
      this.#emit({ kind: 'fault', component: 'github', code: errorCode(error), task: attempt.taskId, channel: attempt.channel })
      this.#transition(attempt, { state: 'deciding' })
      await this.#apply(attempt, { kind: 'hold', question: `Merging failed: ${(error as Error).message}` }, result)
    }
  }

  // --- restart --------------------------------------------------------------

  async #recover(): Promise<void> {
    const journal = await recover({ journal: this.#d.journal, provider: { send: async () => { throw new Error('no send on recovery') }, probe: async () => ({ kind: 'unknown' }) }, control: this.#control() })
    const sessions = new Map<string, string>()
    if (!('ok' in journal)) for (const row of journal) if (row.session) sessions.set(row.key, row.session)
    for (const attempt of this.#d.state.live()) {
      if (attempt.state === 'claimed' || attempt.state === 'launching') {
        await this.#markUncertain(attempt, 'the orchestrator stopped during the launch')
        continue
      }
      try {
        await this.#held(attempt).renew(this.#d.config.board.leaseSeconds)
        this.#leaseRenewedAt.set(attempt.attemptId, this.#d.now())
      } catch {
        await this.#stopAttempt(attempt, 'the orchestrator lost the board claim during a restart')
        this.#transition(attempt, { state: 'settled', outcome: 'claim_lost' })
        continue
      }
      this.#subscribe(attempt)
    }
  }
}

