import { useMatchRoute } from "@tanstack/react-router";

/** Whether the open screen is the timeline, where photos that are uploaded show. */
export const useOnTimeline = (): boolean => useMatchRoute()({ to: "/" }) !== false;
