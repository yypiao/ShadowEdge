import { describe, expect, it } from 'vitest';

describe('OpenAPI SDK 发布边界', () => {
  it('真实服务端契约落地前不导出 profiles/proxies 演示客户端', async () => {
    const sdk = await import('../src/index.js');
    expect(Object.keys(sdk)).toEqual([]);
  });
});
