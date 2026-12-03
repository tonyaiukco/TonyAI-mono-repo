"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { showErrorToast, useDescribeError, useRecordWords, useStableErrorToast } from "@/lib/i18n/hooks";
import type { HandoverImpactDTO, HandoverImpactRequest, HandoverItemDTO, HandoverRecipientDTO, ImmediateHandoverAssignment } from "@/lib/types";

export function HandoverImpact({ id, request, names, onChange }: {
  id: string;
  request: HandoverImpactRequest;
  names: ReadonlyMap<string, string>;
  onChange: (choices: ImmediateHandoverAssignment[]) => void;
}) {
  const t = useTranslations("users.handover");
  const category = useTranslations("categories");
  const words = useRecordWords();
  const [impact, setImpact] = useState<HandoverImpactDTO | null>(null);
  const showError = useStableErrorToast();
  const [failed, setFailed] = useState(false);
  const [choices, setChoices] = useState<ImmediateHandoverAssignment[]>([]);
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify(request);
  useEffect(() => {
    let current = true;
    setFailed(false);
    setImpact(null);
    setChoices([]);
    onChange([]);
    const timer = window.setTimeout(() => {
      api.handoverImpact(id, JSON.parse(key) as HandoverImpactRequest).then(data => {
        if (current) setImpact(data);
      }).catch(error => {
        if (current) { setFailed(true); showError(error); }
      });
    }, 250);
    return () => { current = false; window.clearTimeout(timer); };
  }, [id, key, attempt, onChange, showError]);
  if (failed) return <div role="alert">{t("previewFailed")} <Button type="button" variant="outline" onClick={() => setAttempt(v => v + 1)}>{t("retry")}</Button></div>;
  if (!impact) return <p role="status">{t("loading")}</p>;
  if (!impact.scopes.length) return null;
  return <section className="space-y-2 rounded-md border p-3 text-sm">
    <h3 className="font-medium">{t("impact")}</h3>
    {impact.scopes.map(s => <p key={s.subsidiaryId + s.category}>{names.get(s.subsidiaryId)} · {category(s.category)} · {t(s.entryParty)} · {t("counts", { records: s.editableRecords, packages: s.editablePackages })}{s.existingCompanyRecords ? " · " + t("existingCompanyRecords", { count: s.existingCompanyRecords }) : ""}</p>)}
    {impact.items.map(item => <label key={item.target.id} className="grid gap-1">
      <span>{t(item.target.kind)} · {category(item.category)} · {item.label ?? item.target.id}{item.period && ` · ${words.period(item.period.value)} ${item.period.year}`}</span>
      <Select value={choices.find(c => c.target.id === item.target.id)?.recipientId ?? "defer"} onValueChange={value => {
        const next = choices.filter(c => c.target.id !== item.target.id);
        if (value !== "defer") next.push({ target: item.target, recipientId: value });
        setChoices(next);
        onChange(next);
      }}>
        <SelectTrigger aria-label={t("choose")}><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="defer">{t(item.recipients.length ? "defer" : "noRecipients")}</SelectItem>
          {item.recipients.map(r => <SelectItem key={r.id} value={r.id}>{r.displayName}</SelectItem>)}
        </SelectContent>
      </Select>
    </label>)}
  </section>;
}

function Assignment({ item, changed }: { item: HandoverItemDTO; changed: () => void }) {
  const t = useTranslations("users.handover");
  const describe = useDescribeError();
  const [people, setPeople] = useState<HandoverRecipientDTO[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [chosen, setChosen] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function read() {
    setBusy(true);
    setError("");
    try {
      const page = await api.handoverRecipients(item.id, { cursor: cursor ?? undefined });
      setPeople(previous => [...(previous ?? []), ...page.items]);
      setCursor(page.nextCursor);
    } catch (e) {
      const error = describe(e);
      setError(error.title);
      showErrorToast(error);
    } finally { setBusy(false); }
  }
  async function assign() {
    setBusy(true);
    setError("");
    try {
      await api.assignHandover(item.id, { recipientId: chosen, revision: item.revision });
      toast.success(t("assignedToast"));
      changed();
    } catch (e) {
      const error = describe(e);
      setError(error.title);
      showErrorToast(error);
    } finally { setBusy(false); }
  }
  return <div className="flex flex-wrap items-center gap-2">
    {people === null ? <Button type="button" variant="outline" disabled={busy} onClick={read}>{t("choose")}</Button> : <>
      <Select value={chosen} onValueChange={setChosen} disabled={busy || !people.length}>
        <SelectTrigger aria-label={t("choose")}><SelectValue placeholder={t(people.length ? "choose" : "noRecipients")} /></SelectTrigger>
        <SelectContent>{people.map(p => <SelectItem key={p.id} value={p.id}>{p.displayName}</SelectItem>)}</SelectContent>
      </Select>
      {cursor && <Button disabled={busy} variant="outline" onClick={read}>{t("more")}</Button>}
      <Button disabled={!chosen || busy} onClick={assign}>{t("assign")}</Button>
    </>}
    {error && <p role="alert">{error} <Button variant="outline" onClick={changed}>{t("refresh")}</Button></p>}
  </div>;
}

export function WorkHandovers({ names, onOpen, refreshKey, subsidiaryId }: {
  names: ReadonlyMap<string, string>;
  onOpen?: (item: HandoverItemDTO) => void;
  refreshKey: string;
  subsidiaryId?: string;
}) {
  const t = useTranslations("users.handover");
  const category = useTranslations("categories");
  const words = useRecordWords();
  const describe = useDescribeError();
  const [items, setItems] = useState<HandoverItemDTO[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const seq = useRef(0);
  const mine = !!onOpen;
  const status = useTranslations("recordStatus");
  async function read(after?: string) {
    const token = ++seq.current;
    setBusy(true);
    setError("");
    if (!after) { setItems([]); setCursor(null); }
    try {
      const page = mine ? await api.assignedHandovers({ cursor: after, subsidiaryId }) : await api.pendingHandovers({ cursor: after });
      if (seq.current !== token) return;
      setItems(previous => after ? [...previous, ...page.items] : page.items);
      setCursor(page.nextCursor);
    } catch (e) {
      if (seq.current === token) {
        const error = describe(e);
        setError(error.title);
        showErrorToast(error);
      }
    }
    finally { if (seq.current === token) setBusy(false); }
  }
  useEffect(() => {
    void read();
    const invalidate = () => { seq.current++; };
    return invalidate;
    // The current membership and access mutations invalidate the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey, mine, subsidiaryId]);
  return <section className="space-y-3 rounded-lg border bg-card p-4" aria-label={t(mine ? "mine" : "pending")}>
    <div className="flex items-center justify-between">
      <h2 className="font-semibold">{t(mine ? "mine" : "pending")}</h2>
      <Button variant="ghost" disabled={busy} onClick={() => read()}>{t("refresh")}</Button>
    </div>
    {items.map(item => <div key={item.id} data-testid={'handover-' + item.id} className="flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-sm">
      <span>{names.get(item.subsidiaryId)} · {item.categories.map(c => category(c)).join(", ")} · {t(item.target.kind)} · {item.label || item.target.id}{item.period && ` · ${words.period(item.period.value)} ${item.period.year}`}{item.periods?.map(p => <span key={p.year + p.value}> · {words.period(p.value)} {p.year}</span>)}{item.status && <> · {status(`inline.${item.status}`)}</>} · {t("origin")}{item.reviewNote && <span className="block text-muted-foreground">{item.reviewNote}</span>}</span>
      {onOpen ? <Button variant="outline" onClick={() => onOpen(item)}>{t("open")}</Button> : <Assignment item={item} changed={() => void read()} />}
    </div>)}
    {busy && <p role="status">{t("loading")}</p>}
    {error && <p role="alert">{error}</p>}
    {!error && !items.length && !busy && <p className="text-sm text-muted-foreground">{t("empty")}</p>}
    {cursor && <Button disabled={busy} variant="outline" onClick={() => read(cursor)}>{t("more")}</Button>}
  </section>;
}
