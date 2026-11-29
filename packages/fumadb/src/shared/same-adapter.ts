import type { FumaDB } from "..";

/**
 * Libraries that are generated into the same file must use the same adapter.
 */
export function assertSameAdapter(libraries: readonly Pick<FumaDB<any>, "adapter">[]) {
  const first = libraries[0]?.adapter;
  if (!first) return;

  for (const { adapter } of libraries) {
    if (adapter.name !== first.name)
      throw new Error(
        `[FumaDB] libraries must use the same adapter, found "${first.name}" and "${adapter.name}".`,
      );
  }
}
