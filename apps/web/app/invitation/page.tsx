import type { Metadata } from "next";
import { Suspense } from "react";
import { InvitationLink } from "./invitation-link";

// The fragment carries the invitation's secret until the screen strips it:
// no referrer ever leaves this page with it.
export const metadata: Metadata = { referrer: "no-referrer" };

export default function InvitationPage() {
  return (
    <Suspense>
      <InvitationLink />
    </Suspense>
  );
}
