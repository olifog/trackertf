import {
  MATCH_ARCHIVE_FROM,
  MATCH_ARCHIVE_TO,
  SAMPLING_ENDED_ON,
  SAMPLING_ENDED_URL,
} from "#/lib/sampling";

/**
 * Banner for pages built on casual-match sampling, which ended when Valve
 * stopped publishing its casual servers (see lib/sampling.ts).
 * `archive` adds the frozen date range for pages that still show that data.
 */
export function SamplingEndedNotice({
  archive = false,
  children,
}: {
  archive?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[13px] text-amber-800 dark:text-amber-200/90">
      Valve stopped publishing its casual servers on {SAMPLING_ENDED_ON} (
      <a
        href={SAMPLING_ENDED_URL}
        target="_blank"
        rel="noreferrer"
        className="underline underline-offset-2 hover:opacity-80"
      >
        Steam backend change
      </a>
      ), so casual matches can no longer be sampled.
      {archive && (
        <>
          {" "}
          Match data below is a frozen archive from {MATCH_ARCHIVE_FROM} to {MATCH_ARCHIVE_TO}.
        </>
      )}
      {children && <> {children}</>}
    </div>
  );
}
