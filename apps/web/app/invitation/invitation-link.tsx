"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "use-intl";
import { toast } from "sonner";
import { Leaf, LinkIcon, LogIn, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { api, ApiError } from "@/lib/api";
import { sessionIdOf, tabStorage, writeEmailLinkMarker } from "@/lib/email-link-marker";
import { startInteractiveSession } from "@/lib/idle-session";
import { acceptOwnInvitation } from "@/lib/invitation-acceptance";
import { invitationTokenFromHash, readInvitationToken, storeInvitationToken } from "@/lib/invitation-link";
import { getSupabaseBrowserClient } from "@/lib/supabase";

type State =
  | { phase: "loading" }
  | { phase: "ready" }
  | { phase: "opening" }
  | { phase: "signIn"; organisation: string; email: string }
  | { phase: "invalid" };

/**
 * Where an invitation email lands (phase3-round2-access-tree-and-upload,
 * items 19 and 22): `/invitation#token=…`, valid for seven days.
 *
 * Nothing is sent on load — a mail scanner that opens the link changes
 * nothing, and opening it twice is harmless. On "Continue" the link is opened
 * (`POST /invitations/open`): a new account is signed in through the
 * short-lived handoff it answers, accepts the invitation and goes on to
 * choose a password; an existing account signs in with its own password and
 * the invitation is accepted then (the secret waits in this tab). A closed,
 * expired or unknown link shows one plain sentence and never a code.
 */
export function InvitationLink() {
  const t = useTranslations("auth.invitation");
  const router = useRouter();
  const [state, setState] = useState<State>({ phase: "loading" });

  useEffect(() => {
    const storage = tabStorage();
    const fromLink = invitationTokenFromHash(window.location.hash);
    if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
    if (fromLink) storeInvitationToken(storage, fromLink);
    const token = fromLink ?? readInvitationToken(storage);
    setState((current) => (current.phase !== "loading" ? current : token ? { phase: "ready" } : { phase: "invalid" }));
    // Another link opened in this tab is only a hash change (no reload): it
    // replaces the one kept, and the page asks again (PR2 E2E).
    const onHashChange = () => {
      const next = invitationTokenFromHash(window.location.hash);
      if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
      if (!next) return;
      storeInvitationToken(tabStorage(), next);
      setState((current) => (current.phase === "opening" ? current : { phase: "ready" }));
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  async function onContinue() {
    const token = readInvitationToken(tabStorage());
    if (!token) {
      setState({ phase: "invalid" });
      return;
    }
    setState({ phase: "opening" });
    let opened;
    try {
      opened = await api.openInvitation(token);
    } catch (error) {
      if (error instanceof ApiError && (error.status === 410 || error.status === 400)) {
        setState({ phase: "invalid" });
      } else {
        toast.error(t("unavailable"));
        setState({ phase: "ready" });
      }
      return;
    }
    const supabase = getSupabaseBrowserClient();
    if (opened.audience === "new_account" && opened.handoff) {
      const { tokenHash, type } = opened.handoff;
      const { data, error } = await startInteractiveSession(() => supabase.auth.verifyOtp({ token_hash: tokenHash, type }));
      if (error) {
        setState({ phase: "invalid" });
        return;
      }
      // This tab may now set a password, for this user (`account-access`).
      if (data.user) writeEmailLinkMarker(tabStorage(), data.user.id, sessionIdOf(data.session?.access_token), "invite");
      await acceptOwnInvitation(data.session?.access_token);
      router.replace("/auth/set-password?flow=invite");
      return;
    }
    // An existing account: accepted at once when it is the one signed in here.
    const { data } = await supabase.auth.getSession();
    const signedIn = data.session?.user.email?.toLowerCase() === opened.email.toLowerCase() ? data.session : null;
    if (signedIn && (await acceptOwnInvitation(signedIn.access_token))) {
      toast.success(t("joined", { organisation: opened.organisationName }));
      router.replace("/select-company");
      return;
    }
    setState({ phase: "signIn", organisation: opened.organisationName, email: opened.email });
  }

  const title = state.phase === "invalid" ? t("invalidTitle") : t("title");

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-6">
      <Card className="w-full max-w-sm">
        <CardHeader className="space-y-2">
          <div className="flex items-center gap-2">
            <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary text-primary-foreground">
              <Leaf className="h-5 w-5" />
            </span>
            <span className="text-lg font-semibold">TonyAI</span>
          </div>
          <CardTitle className="text-xl">{title}</CardTitle>
          {(state.phase === "ready" || state.phase === "opening") && <CardDescription>{t("description")}</CardDescription>}
          {state.phase === "signIn" && (
            <CardDescription data-testid="invitation-sign-in">
              {t("signInDescription", { email: state.email, organisation: state.organisation })}
            </CardDescription>
          )}
        </CardHeader>
        <CardContent className="space-y-4">
          {state.phase === "invalid" ? (
            <>
              <div className="flex items-start gap-3 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm" data-testid="invitation-invalid">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                <p>{t("invalid")}</p>
              </div>
              <Button asChild variant="ghost" className="w-full">
                <Link href="/login">{t("toSignIn")}</Link>
              </Button>
            </>
          ) : state.phase === "signIn" ? (
            <Button asChild className="w-full gap-2">
              <Link href="/login">
                <LogIn className="h-4 w-4" />
                {t("signIn")}
              </Link>
            </Button>
          ) : (
            <Button className="w-full gap-2" onClick={onContinue} disabled={state.phase !== "ready"} data-testid="invitation-continue">
              <LinkIcon className="h-4 w-4" />
              {state.phase === "opening" || state.phase === "loading" ? t("opening") : t("continue")}
            </Button>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
