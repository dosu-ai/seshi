export type Capture = {
  capturing: boolean;
  reason: string;
  problems: string[];
};

export type CaptureShape = "capture-1";

/** A sign-in under way: the page to open once seshi has said it, and the code to enter there. */
export type SignIn = { url?: string; code?: string };

declare module "claude-code" {
  interface PluginState {
    seshi: {
      capture: Shaped<Capture | null>;
      banner: string | null;
      signIn: SignIn | null;
    };
  }
}
