'use strict';

/**
 * Manages conversation sessions in memory.
 * Tracks cumulative token usage for context compression decisions.
 *
 * Equivalent to Spring's ChatSession.
 */

// defaultMaxHistory is the per-session message cap unless configured otherwise.
const defaultMaxHistory = 100;

class ChatSession {
  /**
   * @param {string} sessionId
   * @param {object} [opts] - { maxHistory }: caps stored messages; 0 = unlimited.
   */
  constructor(sessionId, opts = {}) {
    this.sessionId = sessionId;
    this.createdAt = Date.now();
    this.messages = [];
    this.lastActiveAt = this.createdAt;

    /** MaxHistory caps len(messages); 0 means unlimited. */
    this.maxHistory = opts.maxHistory ?? defaultMaxHistory;

    /** Token usage from the most recent LLM API response. */
    this.lastTokenUsage = null;

    /** Cumulative prompt tokens across all rounds (represents current context window). */
    this.cumulativePromptTokens = 0;

    /** Total completion tokens across all rounds. */
    this.cumulativeCompletionTokens = 0;
  }

  addMessage(message) {
    this.messages.push(message);
    this._trimHistory();
    this.lastActiveAt = Date.now();
  }

  /**
   * Drop the oldest whole rounds until messages.length <= maxHistory.
   * Cuts only happen at a `user` message boundary so the remaining history never
   * starts with an assistant tool_call or an orphaned tool result (which the LLM
   * API rejects). If no safe cut point exists the history is left untouched.
   */
  _trimHistory() {
    if (this.maxHistory <= 0 || this.messages.length <= this.maxHistory) return;
    while (this.messages.length > this.maxHistory) {
      let cut = -1;
      for (let i = 1; i < this.messages.length; i++) {
        if (this.messages[i].role === 'user') {
          cut = i;
          break;
        }
      }
      if (cut < 0) return;
      this.messages = this.messages.slice(cut);
    }
  }

  /**
   * Replace the entire message list (used by context compression).
   */
  replaceMessages(newMessages) {
    this.messages = newMessages;
    this.lastActiveAt = Date.now();
  }

  /**
   * Record token usage from an LLM API response.
   * prompt_tokens represents the current context window size.
   */
  recordTokenUsage(usage) {
    if (!usage) return;
    this.lastTokenUsage = usage;
    this.cumulativePromptTokens = usage.prompt_tokens || 0;
    this.cumulativeCompletionTokens += usage.completion_tokens || 0;
  }

  getCurrentContextTokens() {
    return this.cumulativePromptTokens;
  }

  clear() {
    this.messages = [];
    this.lastTokenUsage = null;
    this.cumulativePromptTokens = 0;
    this.cumulativeCompletionTokens = 0;
    this.lastActiveAt = Date.now();
  }
}

module.exports = { ChatSession };
