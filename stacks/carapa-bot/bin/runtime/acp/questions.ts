import { sendProtocol as send } from '../protocol/daemon';
import type { RunV1Writer } from '../run-v1';
import type { AcpHarnessContract, AcpQuestionRequest } from './contracts';

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};

/** The questions an agent asked that wait for Board's form answer, published as run-v1 `interaction` events. */
export class AcpQuestions {
  private readonly open = new Map<string, AcpQuestionRequest>();

  constructor(
    private readonly writer: Pick<RunV1Writer, 'append'>,
    private readonly fifo: string,
    private readonly parse: AcpHarnessContract['question'],
    private readonly onAnswered?: () => void,
  ) {}

  get pending(): boolean {
    return this.open.size > 0;
  }

  /** True when the message is a question request: it is published and held open, and gets no reply yet. */
  consume(message: Json): boolean {
    const request = this.parse?.(message);
    if (!request) return false;
    this.open.set(request.id, request);
    this.writer.append({
      type: 'interaction', id: request.id, status: 'requested',
      questions: request.questions.map(({ id, question, options, multiSelect, allowOther }, index, all) => ({
        id, header: all.length > 1 ? `Question ${index + 1}` : 'Question', question, options: options.map(label => ({ label, description: '' })),
        allowOther: allowOther === true, ...(multiSelect ? { multiSelect } : {}),
      })),
    });
    return true;
  }

  /** Replies to the agent with the submitted `{questionId: {answers: labels}}`; throws, leaving the question open, when they do not fit. */
  answer(id: string, submitted: unknown): void {
    const request = this.open.get(id);
    if (!request) throw new Error('the question is not pending: it was answered, cancelled or never asked');
    const answers = record(submitted);
    const selected: Record<string, string[]> = {};
    for (const { id: questionId } of request.questions) {
      const labels = record(answers[questionId]).answers;
      selected[questionId] = Array.isArray(labels) ? labels.map(String) : [];
    }
    send(this.fifo, request.answer(selected));
    this.open.delete(id);
    this.writer.append({ type: 'interaction', id, status: 'answered' });
    this.onAnswered?.();
  }

  /** Ends every open question towards the agent and the run. */
  cancelAll(): void {
    for (const [id, request] of this.open) {
      try {
        send(this.fifo, request.cancel());
      } catch { /* The agent exited; there is nothing left to tell. */ }
      this.writer.append({ type: 'interaction', id, status: 'cancelled' });
    }
    this.open.clear();
  }
}
