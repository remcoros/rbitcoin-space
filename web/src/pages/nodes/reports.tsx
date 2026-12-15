import { useSearchParams } from "@solidjs/router";
import { onSettled, Show } from "solid-js";
import { Empty, ErrorState } from "../../components/States";
import { createRequest, fetchApp, isBusy, isNotFound } from "../../lib/api";
import type { Network } from "../../lib/network";

export const periods = [
  { id: "24h", label: "24 h", words: "24 hours" },
  { id: "7d", label: "7 d", words: "7 days" },
  { id: "30d", label: "30 d", words: "30 days" },
];

export interface ReportWindow {
  from: number;
  expected: number;
  interval: number;
}

export function createReport<T extends ReportWindow>(
  network: () => Network,
  route: "address-book" | "geography",
  name: () => string,
  measured: (data: T) => boolean,
) {
  const [search] = useSearchParams();
  const period = () => periods.find((p) => p.id === search["period"])?.id ?? "24h";
  const [request, { refetch }] = createRequest(period, async (id, signal) => {
    const data = await fetchApp<T>(network(), `/nodes/${route}?period=${id}`, {
      signal,
      once: true,
    });
    return { id, data };
  });
  // The last good report stays available only for the range it describes.
  const report = () => (request.latest?.id === period() ? request.latest.data : undefined);
  onSettled(() => {
    const refresh = () => {
      if (document.hidden || request.loading || isNotFound(request.error)) return;
      const data = request.state === "ready" ? report() : undefined;
      if (data && measured(data) && Date.now() / 1000 < data.from + data.expected * data.interval)
        return;
      refetch();
    };
    const timer = setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  });
  const waiting = () => {
    const error = request.error;
    return isBusy(error) && error.status === 503 && /address book unavailable/i.test(error.message);
  };
  const failure = () => (
    <Show when={request.state === "errored"}>
      <Show
        when={isBusy(request.error)}
        fallback={
          <ErrorState
            title={
              name() === "address book"
                ? "Could not update the address book"
                : `Could not update ${name()}`
            }
            error={request.error}
            retry={refetch}
          />
        }
      >
        <div role="status">
          <Empty
            title={
              waiting()
                ? name() === "address book"
                  ? "Waiting for an address book report"
                  : `Waiting for a ${name()} report`
                : "The server is busy for a moment"
            }
          >
            <p>This page checks again every minute.</p>
            <button type="button" class="btn" onClick={refetch}>
              Try again
            </button>
          </Empty>
        </div>
      </Show>
    </Show>
  );
  return { period, request, report, failure };
}
