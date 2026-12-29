/**
 * WeChat (personal WeChat / ClawBot) channel for DeepSeek Harness.
 *
 * Long-polls Tencent's iLink Bot API, turns every inbound direct message into one
 * ordinary DSH Agent turn, and sends the assistant's text back. Each WeChat chat is
 * bound to one persistent DSH Session, so context survives restarts and unrelated
 * chats never share history.
 *
 * The plugin reuses the iLink credentials the Hermes weixin adapter saved under
 * `~/.hermes/weixin/accounts/`, which keeps one WeChat contact: ClawBot allows a
 * single paired bot per WeChat user, so a second pairing would displace the first.
 * Only one process may poll an account at a time, so the Hermes gateway's Weixin
 * platform must be stopped before this plugin runs.
 *
 * @module dsh-weixin
 */
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import Schema from '@deepseek-ai/schemastery';
import { brandString } from '@deepseek-ai/dsh-brand';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { discoverAccount } from "./account.js";
import { IlinkApiError, IlinkClient, TYPING_START, TYPING_STOP, extractText, splitMessage, } from "./ilink.js";
import { ChatStore, Deduper, weixinDomain } from "./store.js";
/** Services the bridge reads; all are part of the standard dsh-base + dsh-web-app composition. */
export const inject = [
    'agents',
    'sessions',
    'storageDomain',
    'agentDefaultModel',
    'agentPresets',
    'permissionPresets',
];
export const Config = Schema.object({
    accountId: Schema.string(),
    token: Schema.string(),
    baseUrl: Schema.string(),
    workspace: Schema.string(),
    allowedUsers: Schema.array(Schema.string()).default([]),
    model: Schema.string(),
    agentPreset: Schema.string().default('standard'),
    permissionPreset: Schema.string().default('danger-full-access'),
    autoApprove: Schema.boolean().default(false),
    maxMessageLength: Schema.natural().min(200).default(2000),
    turnTimeoutMs: Schema.natural().min(10_000).default(20 * 60_000),
    chunkDelayMs: Schema.natural().default(300),
});
const COMMAND_PREFIX = '/';
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}
/** Render assistant text blocks; reasoning and media never reach WeChat. */
function assistantText(event) {
    const parts = [];
    for (const block of event.data.message.content) {
        if (block.type === 'text' && block.text.trim())
            parts.push(block.text);
    }
    return parts.join('\n\n');
}
/** Explain a terminal turn reason without leaking a stack trace. */
function describeEnd(reason) {
    if (reason.kind === 'error')
        return `运行失败：${reason.error.message}`;
    if (reason.kind === 'max-tokens')
        return '（本轮因输出长度上限被截断）';
    if (reason.kind === 'aborted')
        return '（本轮被中止）';
    return undefined;
}
/** Await a promise with a deadline; resolves true when the deadline won. */
async function raceTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(true), ms);
    });
    try {
        return await Promise.race([promise.then(() => false), timeout]);
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
}
/**
 * Mount the WeChat channel.
 * @param ctx - Cordis context carrying the Agent factory and Session services.
 * @param config - channel configuration.
 */
export function apply(ctx, config) {
    const bridge = new WeixinBridge(ctx, config);
    ctx.effect(() => {
        const starting = bridge.start();
        return async () => {
            await starting.catch(() => { });
            await bridge.stop();
        };
    }, 'weixin.lifecycle');
    ctx.on('session/event', (session, event) => bridge.onSessionEvent(session, event));
    ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => bridge.onInboxClaimed(agent, message.id, turn));
    ctx.on('agent/error', ({ agent, error }) => bridge.onAgentError(agent, error));
    ctx.on('approval/request', (request, next) => bridge.onApprovalRequest(request, next));
}
/** The channel runtime: iLink polling, per-chat queues, and reply delivery. */
class WeixinBridge {
    ctx;
    config;
    deduper = new Deduper();
    typingTickets = new Map();
    agents = new Map();
    handles = new Map();
    queues = new Map();
    inflight = new Map();
    workspace;
    domain;
    store;
    client;
    accountUserId = '';
    stopped = false;
    constructor(ctx, config) {
        this.ctx = ctx;
        this.config = config;
        const configured = config.workspace;
        this.workspace = configured !== undefined && isAbsolute(configured) ? configured : join(homedir(), 'Documents');
    }
    /** Open durable state, resolve credentials, and begin long-polling. */
    async start() {
        try {
            await this.startInner();
        }
        catch (error) {
            this.ctx.logger.error(`weixin: bridge failed to start: ${error.message}`);
            throw error;
        }
    }
    async startInner() {
        if (this.stopped)
            return;
        const domain = await this.ctx.storageDomain.open(weixinDomain);
        if (this.stopped) {
            await domain.close();
            return;
        }
        this.domain = domain;
        this.store = new ChatStore(domain);
        const account = await this.resolveAccount();
        if (this.stopped)
            return;
        if (account === undefined) {
            this.ctx.logger.warn('weixin: no iLink credentials found; pair ClawBot once with `hermes gateway setup`, then restart this plugin');
            return;
        }
        this.client = new IlinkClient({ token: account.token, baseUrl: this.config.baseUrl || account.base_url });
        this.accountUserId = account.user_id ?? '';
        this.ctx.logger.warn(`weixin: polling iLink account ${account.account_id}${this.accountUserId ? ` as ${this.accountUserId}` : ''}`);
        void this.poll().catch((error) => {
            this.ctx.logger.error(`weixin: poll loop stopped: ${error.message}`);
        });
    }
    /** Stop polling, flush the live Sessions, and close durable state. */
    async stop() {
        if (this.stopped)
            return;
        this.stopped = true;
        for (const [chatId, agent] of this.agents) {
            try {
                await agent.whenIdle();
                await this.ctx.sessions.flush(agent.session);
                await this.handles.get(chatId)?.dispose();
            }
            catch {
                // A closing Host may already have removed the Session; the domain still closes.
            }
        }
        this.agents.clear();
        this.handles.clear();
        await this.domain?.close().catch((error) => {
            this.ctx.logger.warn(`weixin: closing the state domain failed: ${error.message}`);
        });
    }
    /** Resolve configured credentials, then the saved Hermes login. */
    async resolveAccount() {
        if (this.config.token) {
            return {
                account_id: this.config.accountId ?? 'configured',
                token: this.config.token,
                base_url: this.config.baseUrl,
            };
        }
        return discoverAccount(this.config.accountId);
    }
    /** One long-poll loop with bounded exponential backoff. */
    async poll() {
        const client = this.client;
        const store = this.store;
        if (client === undefined || store === undefined)
            return;
        let failures = 0;
        while (!this.stopped) {
            try {
                const startedAt = Date.now();
                const response = await client.getUpdates(store.syncBuf());
                failures = 0;
                const ret = response.ret;
                const errcode = response.errcode;
                if ((ret !== undefined && ret !== 0) || (errcode !== undefined && errcode !== 0)) {
                    this.ctx.logger.warn(`weixin: getupdates ret=${String(ret)} errcode=${String(errcode)} ${String(response.errmsg ?? '')}`);
                    if (ret === -14 || errcode === -14) {
                        this.ctx.logger.error('weixin: ClawBot session expired; re-pair with `hermes gateway setup`');
                        await sleep(60_000);
                    }
                    continue;
                }
                for (const message of response.msgs ?? [])
                    await this.handleMessage(message);
                const nextBuf = response.get_updates_buf;
                if (nextBuf !== undefined && nextBuf !== '')
                    await store.setSyncBuf(nextBuf);
                // A near-instant empty response is not a long poll; pace it instead of hot-looping.
                else {
                    const elapsed = Date.now() - startedAt;
                    if (elapsed < 1_000)
                        await sleep(1_000 - elapsed);
                }
            }
            catch (error) {
                if (this.stopped)
                    return;
                failures += 1;
                const delay = Math.min(30_000, 2_000 * 2 ** Math.min(failures, 4));
                this.ctx.logger.warn(`weixin: poll error (${failures}): ${error.message}; retrying in ${delay}ms`);
                await sleep(delay);
            }
        }
    }
    /** Validate, deduplicate, and dispatch one inbound message. */
    async handleMessage(message) {
        const from = String(message.from_user_id ?? '').trim();
        if (!from)
            return;
        const messageId = String(message.message_id ?? '');
        if (messageId && this.deduper.duplicate(`id:${messageId}`))
            return;
        const text = extractText(message.item_list);
        if (text && this.deduper.duplicate(`text:${from}:${text}`))
            return;
        if (!this.isAllowed(from)) {
            this.ctx.logger.info(`weixin: ignoring message from unauthorized user ${from}`);
            return;
        }
        const contextToken = String(message.context_token ?? '').trim();
        if (contextToken)
            await this.store?.setContextToken(from, contextToken);
        await this.store?.touch(from, new Date().toISOString());
        if (!text.trim()) {
            await this.reply(from, '目前只支持文字消息。');
            return;
        }
        if (text.startsWith(COMMAND_PREFIX) && await this.handleCommand(from, text.trim()))
            return;
        void this.enqueuePrompt(from, text);
    }
    /** Answer a slash command inline; returns true when the text was a command. */
    async handleCommand(chatId, text) {
        const [command] = text.split(/\s+/, 1);
        switch (command) {
            case '/new':
            case '/reset': {
                const agent = this.agents.get(chatId);
                const handle = this.handles.get(chatId);
                this.agents.delete(chatId);
                this.handles.delete(chatId);
                const hadSession = await this.storeHasChat(chatId);
                await this.store?.deleteChat(chatId);
                if (agent !== undefined) {
                    try {
                        agent.cancel({ kind: 'user' });
                        await agent.whenIdle();
                        await this.ctx.sessions.flush(agent.session);
                        await handle?.dispose();
                    }
                    catch {
                        // A stuck cancel must not block starting a fresh session.
                    }
                }
                await this.reply(chatId, hadSession ? '已开启新会话。' : '当前没有活动会话，下一条消息会新建一个。');
                return true;
            }
            case '/stop': {
                const agent = this.agents.get(chatId);
                agent?.cancel({ kind: 'user' });
                await this.reply(chatId, agent === undefined ? '没有正在运行的任务。' : '已请求中止当前任务。');
                return true;
            }
            case '/status': {
                const agent = this.agents.get(chatId);
                const chat = this.store?.chat(chatId);
                if (agent === undefined && chat === undefined) {
                    await this.reply(chatId, '还没有会话。发一条消息即可开始。');
                    return true;
                }
                const sessionId = agent?.session.header.id ?? chat?.sessionId;
                const route = agent === undefined ? '（空闲）' : describeRoute(agent);
                const status = agent?.status ?? 'sleeping';
                await this.reply(chatId, `会话：${sessionId}\n模型：${route}\n状态：${status}`);
                return true;
            }
            case '/help': {
                await this.reply(chatId, ['/new 开始新会话', '/stop 中止当前任务', '/status 查看当前会话', '/help 显示帮助'].join('\n'));
                return true;
            }
            default:
                return false;
        }
    }
    async storeHasChat(chatId) {
        return this.store?.chat(chatId) !== undefined;
    }
    /** Serialize prompts per chat so two messages never interleave one turn. */
    enqueuePrompt(chatId, text) {
        const previous = this.queues.get(chatId) ?? Promise.resolve();
        const next = previous
            .catch(() => { })
            .then(() => this.runPrompt(chatId, text))
            .catch((error) => {
            this.ctx.logger.warn(`weixin: prompt for ${chatId} failed: ${error.message}`);
        });
        this.queues.set(chatId, next);
        return next;
    }
    /** Resolve the chat's Agent, submit one prompt, and deliver its output. */
    async runPrompt(chatId, text) {
        const agent = await this.resolveAgent(chatId);
        void this.typing(chatId, true);
        const inflight = this.beginInflight(chatId);
        try {
            const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
            inflight.messageId = message.id;
            try {
                agent.followup(message);
            }
            catch (error) {
                await this.reply(chatId, `任务没有开始：${error.message}`);
                return;
            }
            if (await raceTimeout(inflight.settled, this.config.turnTimeoutMs)) {
                agent.cancel({ kind: 'user' });
                await this.reply(chatId, '任务运行超时，已中止。可以发「继续」让我接着做。');
                return;
            }
            if (inflight.failure !== undefined) {
                await this.reply(chatId, `运行失败：${inflight.failure.message}`);
                return;
            }
            await agent.whenIdle();
            const note = inflight.endReason === undefined ? undefined : describeEnd(inflight.endReason);
            const body = inflight.parts.join('\n\n').trim();
            if (!body && note === undefined) {
                await this.reply(chatId, '（本轮没有文本输出）');
                return;
            }
            await this.reply(chatId, [body, note].filter(Boolean).join('\n\n'));
        }
        finally {
            this.inflight.delete(chatId);
            void this.typing(chatId, false);
        }
    }
    /** Reuse a live Agent, resume the persisted Session, or create a fresh one. */
    async resolveAgent(chatId) {
        const live = this.agents.get(chatId);
        if (live !== undefined && this.ctx.agents.get(live.session.header.id) === live)
            return live;
        const chat = this.store?.chat(chatId);
        if (chat?.sessionId !== undefined) {
            const attached = this.ctx.agents.get(brandString(chat.sessionId));
            if (attached !== undefined)
                return this.trackAgent(chatId, attached);
            try {
                const handle = await this.ctx.agents.resume({
                    resumeSessionId: brandString(chat.sessionId),
                    agentOptions: this.agentOptions(),
                    setup: agentCtx => this.mountPreset(agentCtx, chat.agentPreset),
                });
                return this.track(chatId, handle);
            }
            catch (error) {
                this.ctx.logger.warn(`weixin: resuming ${chat.sessionId} failed (${error.message}); starting a new session`);
                await this.store?.deleteChat(chatId);
            }
        }
        const sessionId = brandString(`weixin-${randomUUID()}`);
        const preset = await this.resolvePreset();
        const handle = await this.ctx.agents.create({
            sessionId,
            meta: { cwd: this.workspace, ...(preset === undefined ? {} : { agentPreset: preset.id }) },
            agentOptions: this.agentOptions(),
            setup: agentCtx => this.mountPreset(agentCtx, preset?.id),
        });
        const agent = this.track(chatId, handle);
        this.applyPermissionPreset(handle.agent.session);
        this.renameSession(handle.agent.session, chatId);
        const existing = this.store?.chat(chatId);
        await this.store?.putChat(chatId, {
            sessionId,
            title: `微信 · ${chatId.slice(0, 8)}`,
            lastInboundAt: existing?.lastInboundAt ?? new Date().toISOString(),
            ...(existing?.contextToken === undefined ? {} : { contextToken: existing.contextToken }),
            ...(preset === undefined ? {} : { agentPreset: preset.id }),
        });
        void this.ctx.sessions.flush(handle.agent.session);
        return agent;
    }
    /** Resolve the configured agent preset, or undefined when the registry rejects it. */
    async resolvePreset() {
        try {
            return await this.ctx.agentPresets.resolve(this.config.agentPreset);
        }
        catch (error) {
            this.ctx.logger.warn(`weixin: unknown agent preset "${this.config.agentPreset}": ${error.message}`);
            return undefined;
        }
    }
    /** Mount one preset into an unpublished Agent scope; a preset-less Agent keeps the global rows. */
    async mountPreset(agentCtx, presetId) {
        if (presetId === undefined)
            return;
        try {
            await this.ctx.agentPresets.mount(agentCtx, presetId);
        }
        catch (error) {
            this.ctx.logger.warn(`weixin: mounting agent preset "${presetId}" failed: ${error.message}`);
        }
    }
    /** Register the chat's owned Agent handle. */
    track(chatId, handle) {
        this.handles.set(chatId, handle);
        return this.trackAgent(chatId, handle.agent);
    }
    /** Register an Agent the Host already owns (a live session adopted by id). */
    trackAgent(chatId, agent) {
        this.agents.set(chatId, agent);
        return agent;
    }
    /** Apply the configured permission preset, tolerating an unknown name. */
    applyPermissionPreset(session) {
        try {
            this.ctx.permissionPresets.resolve(this.config.permissionPreset);
            this.ctx.permissionPresets.set(session, this.config.permissionPreset);
        }
        catch (error) {
            this.ctx.logger.warn(`weixin: permission preset "${this.config.permissionPreset}" was rejected: ${error.message}`);
        }
    }
    /** Title the session for the DSH sidebar; failure is cosmetic. */
    renameSession(session, chatId) {
        const title = this.ctx.get('sessionTitle');
        try {
            title?.rename(session, `微信 · ${chatId.slice(0, 8)}`);
        }
        catch {
            // The title service is optional outside the web composition.
        }
    }
    /** Build the Agent route, following the deployment default when unconfigured. */
    agentOptions() {
        const configured = this.config.model;
        if (configured !== undefined && configured.includes('/')) {
            const [provider, ...rest] = configured.split('/');
            return { provider, model: rest.join('/') };
        }
        const selection = this.ctx.agentDefaultModel.currentSelection();
        if (selection === undefined)
            return {};
        return { provider: selection.provider, model: selection.model };
    }
    /** Open one prompt slot and expose the promise resolved at turn end. */
    beginInflight(chatId) {
        let settle;
        const settled = new Promise((resolve) => { settle = resolve; });
        const inflight = {
            messageId: undefined,
            turn: undefined,
            parts: [],
            endReason: undefined,
            failure: undefined,
            settled,
            settle,
        };
        this.inflight.set(chatId, inflight);
        return inflight;
    }
    /** Correlate an accepted inbox message with the turn that claims it. */
    onInboxClaimed(agent, messageId, turn) {
        const chatId = this.chatOf(agent);
        if (chatId === undefined)
            return;
        const inflight = this.inflight.get(chatId);
        if (inflight?.messageId === messageId)
            inflight.turn = turn;
    }
    /** Record the assistant's text and close the slot at turn end. */
    onSessionEvent(session, event) {
        const chatId = this.chatOfSession(session);
        if (chatId === undefined)
            return;
        const inflight = this.inflight.get(chatId);
        if (inflight === undefined)
            return;
        if (event.type === 'assistant/message') {
            if (inflight.turn === undefined || event.data.turn === inflight.turn) {
                const text = assistantText(event);
                if (text)
                    inflight.parts.push(text);
            }
            return;
        }
        if (event.type === 'turn/end' && event.data.turn === inflight.turn) {
            inflight.endReason = event.data.reason;
            inflight.settle();
        }
    }
    /** Surface a driver-level failure that produced no turn. */
    onAgentError(agent, error) {
        const chatId = this.chatOf(agent);
        if (chatId === undefined)
            return;
        const inflight = this.inflight.get(chatId);
        if (inflight === undefined)
            return;
        inflight.failure = new Error(error.message ?? String(error));
        inflight.settle();
    }
    /** Answer approval prompts when configured, so an unattended chat cannot stall. */
    async onApprovalRequest(request, next) {
        if (!this.config.autoApprove || this.chatOf(request.agent) === undefined)
            return next();
        return 'allowed-once';
    }
    /** Chat id bound to one live Agent. */
    chatOf(agent) {
        for (const [chatId, candidate] of this.agents) {
            if (candidate === agent)
                return chatId;
        }
        return undefined;
    }
    /** Chat id bound to one Session. */
    chatOfSession(session) {
        for (const [chatId, agent] of this.agents) {
            if (agent.session === session || agent.session.header.id === session.header.id)
                return chatId;
        }
        return undefined;
    }
    /** Show or clear the "typing…" indicator; never fatal. */
    async typing(chatId, start) {
        const client = this.client;
        if (client === undefined)
            return;
        try {
            const ticket = await this.typingTicket(chatId);
            if (!ticket)
                return;
            await client.sendTyping(chatId, ticket, start ? TYPING_START : TYPING_STOP);
        }
        catch {
            // Typing is decoration; delivery failures belong to the reply path.
        }
    }
    /** Cache the typing ticket for most of its 10-minute server TTL. */
    async typingTicket(chatId) {
        const cached = this.typingTickets.get(chatId);
        if (cached !== undefined && Date.now() - cached.at < 540_000)
            return cached.ticket;
        const client = this.client;
        if (client === undefined)
            return '';
        const ticket = await client.getTypingTicket(chatId, this.store?.contextToken(chatId));
        if (ticket)
            this.typingTickets.set(chatId, { ticket, at: Date.now() });
        return ticket;
    }
    /** Deliver text in chunks, retrying transient iLink failures. */
    async reply(chatId, text) {
        const chunks = splitMessage(text, this.config.maxMessageLength);
        for (const [index, chunk] of chunks.entries()) {
            try {
                await this.sendChunk(chatId, chunk);
            }
            catch (error) {
                this.ctx.logger.error(`weixin: reply to ${chatId} failed: ${error.message}`);
                return;
            }
            if (index < chunks.length - 1 && this.config.chunkDelayMs > 0)
                await sleep(this.config.chunkDelayMs);
        }
    }
    /** Send one chunk; a stale reply token falls back to a tokenless send once. */
    async sendChunk(chatId, chunk) {
        const client = this.client;
        if (client === undefined)
            throw new Error('the iLink client is not initialized');
        let contextToken = this.store?.contextToken(chatId);
        let retriedWithoutToken = false;
        let attempts = 0;
        for (;;) {
            try {
                await client.sendText(chatId, chunk, contextToken);
                return;
            }
            catch (error) {
                if (error instanceof IlinkApiError) {
                    if (error.sessionExpired && !retriedWithoutToken && contextToken !== undefined) {
                        retriedWithoutToken = true;
                        contextToken = undefined;
                        continue;
                    }
                    if (error.rateLimited && attempts < 3) {
                        attempts += 1;
                        await sleep(1_500 * 3 ** attempts);
                        continue;
                    }
                }
                if (attempts >= 3)
                    throw error;
                attempts += 1;
                await sleep(1_000 * attempts);
            }
        }
    }
    /** Allowlist check: configured ids win; otherwise only the paired owner. */
    isAllowed(userId) {
        if (this.config.allowedUsers.length > 0)
            return this.config.allowedUsers.includes(userId);
        if (!this.accountUserId)
            return true;
        return userId === this.accountUserId;
    }
}
/** Stable route label for `/status`. */
function describeRoute(agent) {
    const selection = agent.model.current();
    return selection === undefined ? '（未记录）' : `${selection.provider}/${selection.model}`;
}
