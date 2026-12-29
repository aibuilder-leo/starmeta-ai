import { markdownText } from '../Markdown';
import { useState } from 'react';
import type { QuestionAnswer } from '@starmeta-ai/contracts/rd';
import { oidcMode } from '../../rd-transport';
import { api } from '../api';
import type { V3Session } from '../types';
import { Button, InlineError, useAction } from '../ui';
import { HandlerNotice } from './HandlerNotice';

export function canAnswerQuestions(session: V3Session) {
  if (session.handling?.actionableByMe === false) return false;
  return session.p1Features ? session.p1Features.canAnswer === true : !oidcMode;
}

export function BlockingQuestions({ session, refresh, notify }: {
  session: V3Session; refresh: () => void; notify: (message: string) => void;
}) {
  const [drafts, setDrafts] = useState<Map<string, QuestionAnswer>>(() => new Map());
  const { run, busy, error, clear } = useAction('回答失败');
  const [submitted, setSubmitted] = useState(false);
  const canAnswer = canAnswerQuestions(session);
  const select = (answer: QuestionAnswer) => setDrafts((old) => new Map(old).set(answer.questionId, answer));
  const answers = session.questions.flatMap<QuestionAnswer>(({ id }) => {
    const answer = drafts.get(id);
    if (!answer) return [];
    if ('optionId' in answer) return [answer];
    const text = answer.text.trim();
    return text ? [{ questionId: id, text }] : [];
  });
  const complete = !submitted && answers.length > 0 && answers.length === session.questions.length;
  const submit = () => {
    if (!canAnswer || busy || !complete) return;
    void run(() => api.answer(session.task.id, { expectedVersion: session.task.version, answers }), () => {
      setSubmitted(true);
      setDrafts(new Map());
      notify('已回答');
    }).then(refresh);
  };
  return (
    <form className="v3-dock v3-dock-questions" aria-label="阻塞问题" data-testid="dock" onSubmit={(event) => { event.preventDefault(); submit(); }}>
      {session.questions.map((question) => {
        const answer = drafts.get(question.id);
        const writing = answer !== undefined && 'text' in answer;
        return <fieldset key={question.id} disabled={!canAnswer || busy || submitted} className="v3-form">
          <legend><strong>{markdownText(question.prompt)}</strong></legend>
          <div className="v3-dock-actions">
            {question.options.map((option) => {
              const active = answer !== undefined && 'optionId' in answer && answer.optionId === option.id;
              return <button type="button" key={option.id} aria-pressed={active} className={active ? 'v3-btn v3-btn-primary' : 'v3-btn v3-btn-default'}
                onClick={() => select({ questionId: question.id, optionId: option.id })}>{markdownText(option.label)}{option.recommended ? '（推荐）' : ''}</button>;
            })}
            <button type="button" aria-pressed={writing} className={writing ? 'v3-btn v3-btn-primary' : 'v3-btn v3-btn-default'}
              onClick={() => { if (!writing) select({ questionId: question.id, text: '' }); }}>自己写</button>
          </div>
          {writing && <label>你的回答<textarea maxLength={500} rows={2} value={answer.text}
            onChange={(event) => select({ questionId: question.id, text: event.target.value })} /></label>}
        </fieldset>;
      })}
      {canAnswer ? <>
        <Button kind="primary" type="submit" disabled={busy || !complete}>{submitted ? '已提交' : '提交回答'}</Button>
        <InlineError message={error} onRetry={!busy && complete ? submit : undefined} onDismiss={clear} />
      </> : session.handling ? <HandlerNotice taskId={session.task.id} handling={session.handling} canRemind={Boolean(session.p1Features?.canRemind)} notify={notify} />
        : <p className="v3-tiny">等待任务负责人或项目负责人回答。</p>}
      {canAnswer && <p className="v3-note">每题选一项，或自己写。提交后员工会接着处理。</p>}
    </form>
  );
}
