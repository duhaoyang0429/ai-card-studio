import { expect, it } from 'vitest';
import type { FinishArgs } from '@rcs/shared';
import { AGENT_TOOLS } from '../tools';

it('requires a string summary in the finish tool shared with the browser', () => {
  const args: FinishArgs = { summary: '已精简重复段落' };
  const finish = AGENT_TOOLS.find(tool => tool.function.name === 'finish');
  expect(finish?.function.parameters).toMatchObject({
    type: 'object',
    properties: { summary: { type: typeof args.summary } },
    required: expect.arrayContaining(['summary']),
  });
});
