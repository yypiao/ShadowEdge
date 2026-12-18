/**
 * 云端任务只指定环境，不保证浏览器仍在运行。
 * 返回是否由本次调用启动，调用方据此决定是否需要负责后续清理。
 */
export async function ensureProfileRunning(input: {
  profileId: string;
  isActive: (profileId: string) => boolean;
  launch: (options: { profileId: string }) => Promise<unknown>;
}): Promise<boolean> {
  if (input.isActive(input.profileId)) return false;
  await input.launch({ profileId: input.profileId });
  return true;
}
