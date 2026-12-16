import { describe, it, expect } from 'vitest';
import type { TaskItem } from './my-task';
import { clientsOf, columnsOf, dueWords, holdWords, isLate, matchesText, placeIn, tally, withMoves, type BoardMove } from './workboard';

const TODAY = '2026-12-15';
let n = 0;
const task = (over: Partial<TaskItem> = {}): TaskItem =>
  ({ id: `t${++n}`, title: 'Banner', status: 'TODO', priority: 'MEDIUM', dueDate: '2026-12-18T00:00:00.000Z', clientName: 'Delta', boardOrder: null, ...over }) as TaskItem;
const ids = (list: TaskItem[]) => list.map((t) => t.id);
const move = (over: Partial<BoardMove>): BoardMove => ({ key: 1, id: 'a', status: 'TODO', order: null, at: '2026-12-15T06:00:00.000Z', ...over });

describe('columns', () => {
  it('a cancelled task is in none of them', () => {
    const c = columnsOf([task({ status: 'CANCELLED' })]);
    expect(Object.values(c).flat()).toEqual([]);
  });

  it('arranged tasks keep their order, with anything new on top in the order it came', () => {
    const c = columnsOf([task({ id: 'b', boardOrder: 1 }), task({ id: 'new1' }), task({ id: 'a', boardOrder: 0 }), task({ id: 'new2' })]);
    expect(ids(c.TODO)).toEqual(['new1', 'new2', 'a', 'b']);
  });

  it('Done is newest first, however it was arranged before it was finished', () => {
    const c = columnsOf([
      task({ id: 'old', status: 'DONE', completedAt: '2026-12-10T10:00:00.000Z', boardOrder: 0 }),
      task({ id: 'new', status: 'DONE', completedAt: '2026-12-14T10:00:00.000Z', boardOrder: 5 }),
    ]);
    expect(ids(c.DONE)).toEqual(['new', 'old']);
  });
});

describe('dropping a card', () => {
  it('goes where it was dropped', () => {
    expect(placeIn(['a', 'b', 'c'], ['a', 'b', 'c'], 'x', 0)).toEqual(['x', 'a', 'b', 'c']);
    expect(placeIn(['a', 'b', 'c'], ['a', 'b', 'c'], 'x', 3)).toEqual(['a', 'b', 'c', 'x']);
    expect(placeIn(['a', 'b', 'c'], ['a', 'b', 'c'], 'a', 2)).toEqual(['b', 'c', 'a']);
    expect(placeIn([], [], 'x', 0)).toEqual(['x']);
  });

  it('with part of the column on screen, lands under the card shown above it and moves nothing hidden', () => {
    // Only b and d are shown (one client). Dropped between them.
    expect(placeIn(['a', 'b', 'c', 'd'], ['b', 'd'], 'x', 1)).toEqual(['a', 'b', 'x', 'c', 'd']);
  });
});

describe('a move not saved yet', () => {
  const list = [task({ id: 'a', boardOrder: null }), task({ id: 'b', status: 'IN_PROGRESS', boardOrder: 0 })];

  it('shows in its new column and place, and leaves the server’s list alone', () => {
    const out = withMoves(list, [move({ status: 'IN_PROGRESS', order: ['b', 'a'] })]);
    expect(ids(columnsOf(out).IN_PROGRESS)).toEqual(['b', 'a']);
    expect(list[0].status).toBe('TODO');
    expect(withMoves(list, [])).toBe(list);
  });

  it('on hold carries what it waits on; done carries when', () => {
    const held = withMoves(list, [move({ status: 'ON_HOLD', waitingOn: 'CLIENT', order: ['a'] })])[0];
    expect(held).toMatchObject({ status: 'ON_HOLD', waitingOn: 'CLIENT', waitingSince: '2026-12-15T06:00:00.000Z' });
    expect(withMoves([held], [move({ status: 'DONE' })])[0]).toMatchObject({ status: 'DONE', waitingOn: null, completedAt: '2026-12-15T06:00:00.000Z' });
  });

  it('rearranging a held task does not restart its wait', () => {
    const held = task({ id: 'a', status: 'ON_HOLD', waitingOn: 'ANOTHER_PERSON', waitingSince: '2026-12-01T06:00:00.000Z' });
    expect(withMoves([held], [move({ status: 'ON_HOLD', order: ['a'] })])[0]).toMatchObject({ waitingOn: 'ANOTHER_PERSON', waitingSince: held.waitingSince });
  });
});

describe('what a card says', () => {
  it('late is for open work, never for a task on hold', () => {
    const due = { dueDate: '2026-12-13T00:00:00.000Z', dueTime: null };
    expect(dueWords({ ...due, status: 'TODO' }, TODAY)).toBe('2 days late');
    expect(isLate({ ...due, status: 'ON_HOLD' }, TODAY)).toBe(false);
    expect(isLate({ ...due, status: 'DONE' }, TODAY)).toBe(false);
  });

  it('the due date in words, with its time', () => {
    const due = (d: string, dueTime: string | null = null) => dueWords({ status: 'TODO', dueDate: `${d}T00:00:00.000Z`, dueTime }, TODAY);
    expect(due('2026-12-14')).toBe('1 day late');
    expect(due('2026-12-15', '17:30')).toBe('Due today · 5:30 pm');
    expect(due('2026-12-16')).toBe('Due tomorrow');
    expect(due('2026-12-18')).toBe('Due 18 Dec');
  });

  it('what it waits on, and for how long', () => {
    expect(holdWords({ waitingOn: 'CLIENT' }, '2026-12-11', TODAY)).toBe('Waiting on the client, 4 days');
    expect(holdWords({ waitingOn: 'ANOTHER_PERSON' }, TODAY, TODAY)).toBe('Waiting on someone else, since today');
    expect(holdWords({ waitingOn: null }, null, TODAY)).toBe('On hold');
  });
});

describe('clients', () => {
  const list = [
    task({ clientName: 'Internal' }),
    task({ clientName: 'Orbit', status: 'DONE', completedAt: '2026-12-14T10:00:00.000Z' }),
    task({ clientName: 'Delta', dueDate: '2026-12-10T00:00:00.000Z' }),
    task({ clientName: 'Delta', status: 'ON_HOLD', dueDate: '2026-12-10T00:00:00.000Z' }),
  ];

  it('by name, the studio’s own work last', () => {
    expect(clientsOf(list)).toEqual(['Delta', 'Orbit', 'Internal']);
  });

  it('counts what is open, late and on hold, with a block per task in column order', () => {
    expect(tally(list.filter((t) => t.clientName === 'Delta'), TODAY)).toEqual({ open: 2, late: 1, onHold: 1, blocks: ['TODO', 'ON_HOLD'] });
    expect(tally(list, TODAY).blocks).toEqual(['TODO', 'TODO', 'ON_HOLD', 'DONE']);
  });

  it('finds by title, client or job', () => {
    const t = task({ title: 'Reel cover', clientName: 'Delta' });
    expect(matchesText(t, 'December 2026 retainer', ' retainer ')).toBe(true);
    expect(matchesText(t, null, 'delta')).toBe(true);
    expect(matchesText(t, null, 'orbit')).toBe(false);
  });
});
