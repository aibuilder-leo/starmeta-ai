import { ErrorCodes, RdError, type QuestionAnswer } from '@starmeta-ai/contracts/rd';
import type { Question } from './runtime';

export type StoredQuestion = Question & { platformOwned?: true };

export function answerSummary(answers: readonly QuestionAnswer[], optionSummary: string): string {
  return answers.some((answer) => 'text' in answer) ? '已用文字回答' : optionSummary;
}

export const DELIVERY_QUESTION: Question = {
  id: 'q_delivery', prompt: '验证通过后，交付方式用哪一种？', noAssume: true,
  options: [
    { id: 'merge_request', label: '推任务分支并创建 MR', recommended: true },
    { id: 'push', label: '只推任务分支' },
    { id: 'diff', label: '只保留 diff，不推送' },
  ],
};

export const SCOPE_QUESTION: Question = {
  id: 'q_scope', prompt: '应按什么范围处理？',
  options: [
    { id: 'current', label: '按现有范围处理', recommended: true },
    { id: 'adjust', label: '调整范围' },
  ],
};

export const CONFIRM_ASSUMPTIONS_QUESTION: Question = {
  id: 'q_confirm_assumptions', prompt: '已按假设完成分析，写入代码需要你确认假设', noAssume: true,
  options: [
    { id: 'confirm', label: '确认假设', recommended: true },
    { id: 'revise', label: '需要修改假设' },
  ],
};

const questions = [DELIVERY_QUESTION, SCOPE_QUESTION, CONFIRM_ASSUMPTIONS_QUESTION];
const content = (question: Question) => JSON.stringify({
  id: question.id, prompt: question.prompt,
  options: question.options.map(({ id, label }) => ({ id, label })),
});

export function platformQuestion(question: Question): StoredQuestion | undefined {
  const trusted = questions.find((candidate) => content(candidate) === content(question));
  return trusted ? { ...trusted, options: trusted.options.map((option) => ({ ...option })), platformOwned: true } : undefined;
}

export function untrustedQuestion(question: Question): StoredQuestion {
  return { id: question.id, prompt: question.prompt, options: question.options.map(({ id, label, recommended }) => ({
    id, label, ...(recommended === undefined ? {} : { recommended }),
  })), ...(question.noAssume === undefined ? {} : { noAssume: question.noAssume }) };
}

export function validateQuestionAnswers(questions: StoredQuestion[], answers: QuestionAnswer[]): { confirmsAssumptions: boolean } {
  const byId = new Map(questions.map((question) => [question.id, question]));
  const answered = new Set(answers.map((answer) => answer.questionId));
  const valid = answers.length === questions.length && answered.size === questions.length && answers.every((answer) => {
    const question = byId.get(answer.questionId);
    return question && ('text' in answer || question.options.some((option) => option.id === answer.optionId));
  });
  if (!valid) throw new RdError(ErrorCodes.validation, '请逐题回答并选择有效选项或填写文字');

  const confirmation = byId.get(CONFIRM_ASSUMPTIONS_QUESTION.id);
  const confirmsAssumptions = Boolean(confirmation?.platformOwned && platformQuestion(confirmation)) &&
    answers.some((answer) => answer.questionId === CONFIRM_ASSUMPTIONS_QUESTION.id && 'optionId' in answer && answer.optionId === 'confirm');
  return { confirmsAssumptions };
}
