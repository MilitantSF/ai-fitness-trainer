import type { ActiveTab } from "./state.ts";

/**
 * The screen the app opens on at launch. An in-progress workout never pulls the
 * launch onto the Workout tab: Home shows Resume Workout, and the Workout tab
 * opens the running session, so the user chooses when to go back to it.
 */
export function initialLaunchTab(input: { onboardingCompleted: boolean }): ActiveTab {
  return input.onboardingCompleted ? "home" : "onboarding";
}
