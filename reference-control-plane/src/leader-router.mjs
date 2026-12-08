/**
 * L3 @Leader Capture Normalization, 4-Way Explicit Router, and Same-Chat Continuation Cleanup.
 * Addresses field-tested pitfalls #3 (terminal capture leak), #4 (ordered session close),
 * and #6 (IM rich-text / card / quoted-reply read-back normalization).
 */

/**
 * Normalize diverse IM message structures (plain text, post/rich-text blocks, interactive cards,
 * quoted parent message, local attachment paths) into a single deterministic plain-text view.
 */
export function normalizeMessageContent(event) {
  if (!event || typeof event !== 'object') return '';
  const parts = [];

  if (typeof event.text === 'string' && event.text.trim()) {
    parts.push(event.text.trim());
  }

  if (Array.isArray(event.richTextBlocks)) {
    for (const block of event.richTextBlocks) {
      if (typeof block?.text === 'string' && block.text.trim()) parts.push(block.text.trim());
      if (typeof block?.href === 'string' && block.href.trim()) parts.push(block.href.trim());
    }
  }

  if (event.card && typeof event.card === 'object') {
    if (event.card.title) parts.push(`[Card] ${event.card.title}`);
    if (event.card.markdown) parts.push(event.card.markdown);
  }

  if (event.quotedText && typeof event.quotedText === 'string' && event.quotedText.trim()) {
    parts.push(`[Quoted] ${event.quotedText.trim()}`);
  }

  if (Array.isArray(event.attachments) && event.attachments.length > 0) {
    const names = event.attachments
      .map(a => `${a.type ?? 'file'}:${a.localPath ?? a.name ?? 'unknown'}`)
      .join(', ');
    parts.push(`[Attachments] ${names}`);
  }

  return parts.join('\n').trim();
}

function stripLeadingMention(text) {
  return text.replace(/^(?:@\S+\s+)+/, '').trim();
}

/**
 * Deterministic 4-way @Leader message router:
 *   1. pause / resume[:hint] control commands
 *   2. explicit confirm-execute -> revise()
 *   3. silent Architect Q&A proxy during approval / human_acceptance (keeps approval seal intact)
 *   4. general discussion Q&A
 */
export function routeLeaderEvent({ task, event, leaderBotId }) {
  if (!event || event.senderRole === 'bot') return { action: 'ignore', reason: 'bot_sender' };
  if (task?.spec?.decisionActor && event.senderId !== task.spec.decisionActor) {
    return { action: 'ignore', reason: 'non_owner_sender' };
  }

  const mentions = Array.isArray(event.mentions) ? event.mentions : [];
  const normalized = normalizeMessageContent(event);
  const explicitlyMentioned =
    (leaderBotId && mentions.includes(leaderBotId)) || /^@(leader|bot_leader)\b/i.test(normalized);
  if (!explicitlyMentioned) {
    return { action: 'ignore', reason: 'leader_not_mentioned' };
  }

  const body = stripLeadingMention(normalized);
  if (/^(暂停|\/pause)$/i.test(body)) {
    return { action: 'pause', text: body };
  }
  const resumeMatch = body.match(/^(?:继续|\/resume)(?:[:：]\s*([\s\S]+))?$/i);
  if (resumeMatch) {
    return { action: 'resume', hint: (resumeMatch[1] ?? '').trim() };
  }
  const confirmMatch = body.match(/^(?:确认执行|\/revise)(?:[:：]\s*([\s\S]+))?$/i);
  if (confirmMatch) {
    return { action: 'revise', instructions: (confirmMatch[1] ?? '').trim() || body };
  }

  if (task && ['approval', 'human_acceptance'].includes(task.stage)) {
    return { action: 'proxy_architect_qa', question: body };
  }
  return { action: 'discussion_qa', question: body };
}

/**
 * Terminal & Same-Chat Continuation Cleanup:
 *  - Phase A (sync preflight): immediately unbind capture so the chat channel is never stuck.
 *  - Phase B (async delayed ordered close): wait delayMs so Leader's final reply finishes flushing,
 *    then close all non-Leader sessions FIRST and close Leader session LAST.
 */
export async function runTerminalSessionCleanup({ task, gateway, captureId, delayMs = 1500 }) {
  // Phase A: synchronous capture unbind
  if (captureId && typeof gateway.closeCapture === 'function') {
    await gateway.closeCapture(captureId);
  }

  const sessions = task?.spec?.sessions ?? {};
  const entries = Object.entries(sessions);
  const nonLeader = entries.filter(([role]) => role !== 'leader');
  const leaderEntry = entries.find(([role]) => role === 'leader');

  const closePromise = (async () => {
    if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
    const closed = [];
    for (const [role, sessionId] of nonLeader) {
      if (typeof gateway.closeSession === 'function') {
        await gateway.closeSession(sessionId);
      }
      closed.push({ role, sessionId });
    }
    if (leaderEntry) {
      const [role, sessionId] = leaderEntry;
      if (typeof gateway.closeSession === 'function') {
        await gateway.closeSession(sessionId);
      }
      closed.push({ role, sessionId });
    }
    return closed;
  })();

  return { captureUnbound: Boolean(captureId), closePromise };
}
