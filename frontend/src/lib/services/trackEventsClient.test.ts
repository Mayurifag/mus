import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { get } from "svelte/store";
import {
  closeTrackUpdateEvents,
  connectTrackUpdateEvents,
  trackUpdatesConnectionStatus,
} from "./trackEventsClient";

let sources: EventSource[];

beforeEach(() => {
  sources = [];
  vi.stubGlobal(
    "EventSource",
    Object.assign(
      vi.fn(function () {
        const source = {
          readyState: 0,
          close: vi.fn(),
          onopen: null,
          onmessage: null,
          onerror: null,
        } as unknown as EventSource;
        sources.push(source);
        return source;
      }),
      { CLOSED: 2 },
    ),
  );
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  closeTrackUpdateEvents();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("track event connection", () => {
  it("reports connection state and forwards parsed events", () => {
    const onMessage = vi.fn();
    const onOpen = vi.fn();
    connectTrackUpdateEvents(onMessage, onOpen);
    const source = sources[0];
    expect(get(trackUpdatesConnectionStatus)).toBe("connecting");
    source.onopen?.call(source, new Event("open"));
    expect(get(trackUpdatesConnectionStatus)).toBe("connected");
    expect(onOpen).toHaveBeenCalledOnce();
    source.onmessage?.call(
      source,
      new MessageEvent("message", {
        data: JSON.stringify({ action_key: "track_added" }),
      }),
    );
    expect(onMessage).toHaveBeenCalledWith({ action_key: "track_added" });
  });

  it("lets EventSource reconnect and closes it on cleanup", () => {
    vi.useFakeTimers();
    connectTrackUpdateEvents(vi.fn());
    const source = sources[0];
    source.onerror?.call(source, new Event("error"));
    expect(get(trackUpdatesConnectionStatus)).toBe("reconnecting");
    vi.advanceTimersByTime(5000);
    expect(sources).toHaveLength(1);
    source.onopen?.call(source, new Event("open"));
    expect(get(trackUpdatesConnectionStatus)).toBe("connected");
    closeTrackUpdateEvents();
    expect(source.close).toHaveBeenCalledOnce();
    expect(get(trackUpdatesConnectionStatus)).toBe("disconnected");
  });

  it("reopens a terminally closed stream unless the layout unmounts", () => {
    vi.useFakeTimers();
    connectTrackUpdateEvents(vi.fn());
    const fail = (source: EventSource) => {
      Object.assign(source, { readyState: EventSource.CLOSED });
      source.onerror?.call(source, new Event("error"));
    };
    fail(sources[0]);
    vi.advanceTimersByTime(5000);
    expect(sources).toHaveLength(2);
    fail(sources[1]);
    closeTrackUpdateEvents();
    vi.advanceTimersByTime(5000);
    expect(sources).toHaveLength(2);
  });
});
