export type Capture = {
  capturing: boolean;
  reason: string;
  problems: string[];
};

export type CaptureShape = "capture-1";

/** A sign-in under way: the page to open once seshi has said it, and the code to enter there. */
export type SignIn = { url?: string; code?: string };

/** What the line above the prompt says for a while, with a page that helps. */
export type Banner = { text: string; href: string };

declare module "claude-code" {
  interface PluginState {
    seshi: {
      capture: Shaped<Capture | null>;
      banner: string | Banner | null;
      signIn: SignIn | null;
    };
  }
}
