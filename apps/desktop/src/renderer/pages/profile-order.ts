export type ProfileDropPosition = 'before' | 'after';

export function moveProfile<T extends { id: string }>(
  profiles: T[],
  sourceId: string,
  targetId: string,
  position: ProfileDropPosition,
): T[] {
  if (sourceId === targetId) return profiles;
  const source = profiles.find((profile) => profile.id === sourceId);
  const target = profiles.find((profile) => profile.id === targetId);
  if (!source || !target) return profiles;
  const remaining = profiles.filter((profile) => profile.id !== sourceId);
  const targetIndex = remaining.findIndex((profile) => profile.id === targetId);
  const insertionIndex = targetIndex + (position === 'after' ? 1 : 0);
  return [
    ...remaining.slice(0, insertionIndex),
    source,
    ...remaining.slice(insertionIndex),
  ];
}
