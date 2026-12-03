import { describe, expect, it } from 'vitest';
import { moveProfile } from '../src/renderer/pages/profile-order.js';

const items = (ids: string[]) => ids.map((id) => ({ id }));

describe('环境卡片排序', () => {
  it('支持移动到目标前后，未命中的拖动不修改列表', () => {
    expect(moveProfile(items(['a', 'b', 'c']), 'a', 'c', 'after').map((item) => item.id)).toEqual(['b', 'c', 'a']);
    expect(moveProfile(items(['a', 'b', 'c']), 'c', 'a', 'before').map((item) => item.id)).toEqual(['c', 'a', 'b']);
    const original = items(['a', 'b']);
    expect(moveProfile(original, 'a', 'a', 'before')).toBe(original);
    expect(moveProfile(original, 'missing', 'a', 'before')).toBe(original);
  });

  it('筛选后拖动会保留未显示环境的相对稳定顺序', () => {
    const all = items(['a', 'hidden-a', 'b', 'hidden-b', 'c']);
    const next = moveProfile(all, 'a', 'b', 'after');
    expect(next.map((item) => item.id)).toEqual(['hidden-a', 'b', 'a', 'hidden-b', 'c']);
    expect(next.filter((item) => !item.id.startsWith('hidden')).map((item) => item.id)).toEqual(['b', 'a', 'c']);
  });
});
