"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { motion } from "framer-motion";
import { Repeat, Plus, Play, Trash2, Zap, CalendarClock } from "lucide-react";
import { useAppState } from "@/lib/app-state";
import { useCollection } from "@/lib/db/hooks";
import { useInvoices } from "@/hooks/use-entity-data";
import {
  saveTemplate,
  deleteTemplate,
  makeTemplateFromInvoice,
  makeInvoiceFromTemplate,
  refusedOnCredit,
  sendInvoice,
} from "@/lib/db/repo";
import { getById } from "@/lib/db/database";
import { runRecurring } from "@/lib/recurring-client";
import { CADENCES, cadenceLabel, isDue } from "@/lib/domain/recurring";
import { formatMoney } from "@/lib/domain/money";
import { formatDate } from "@/lib/utils";
import { useGatewayMode } from "@/lib/gateway/mode";
import { SIMULATED_SEND_NOTE } from "@/lib/gateway/disclosure";
import type { Invoice, RecurringCadence, RecurringTemplate } from "@/lib/domain/types";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/controls";
import { EmptyState } from "@/components/ui/empty-state";
import { Modal, ConfirmDialog } from "@/components/ui/modal";
import {
  captureCreditRefusal,
  CreditRefusalDialog,
  type CreditRefusal,
} from "@/components/invoice/credit-refusal";
import { toast } from "sonner";

const inputCls =
  "mt-1.5 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none ring-primary/30 focus:ring-2";

export default function RecurringPage() {
  const { currentEntity } = useAppState();
  const router = useRouter();
  const { data: templates } = useCollection<RecurringTemplate>("recurring", {
    index: currentEntity ? { name: "entityId", value: currentEntity.id } : undefined,
    sort: (a, b) => a.nextRunDate.localeCompare(b.nextRunDate),
    deps: [currentEntity?.id],
  });
  const { invoices } = useInvoices((i) => i.direction === "OUTBOUND");

  const [creating, setCreating] = React.useState(false);
  const [deleting, setDeleting] = React.useState<RecurringTemplate | null>(null);
  const [running, setRunning] = React.useState(false);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  /* What the last run raised and could not send. Held whole rather than counted:
   * a credit refusal is not a template that failed to generate, and telling the
   * two apart is the difference between "look at the schedule" and "look at the
   * customer". */
  const [refusals, setRefusals] = React.useState<CreditRefusal[]>([]);
  const [overriding, setOverriding] = React.useState<string | null>(null);
  const gateway = useGatewayMode();

  // New-template form state
  const [srcId, setSrcId] = React.useState("");
  const [name, setName] = React.useState("");
  const [cadence, setCadence] = React.useState<RecurringCadence>("MONTHLY");
  const [start, setStart] = React.useState(new Date().toISOString().slice(0, 10));
  const [autoSend, setAutoSend] = React.useState(false);

  const dueCount = templates.filter((t) => t.active && isDue(t.nextRunDate)).length;

  const create = async () => {
    if (!currentEntity) return;
    const src = invoices.find((i) => i.id === srcId);
    if (!src) {
      toast.error("Pick an invoice to base the template on");
      return;
    }
    const t = makeTemplateFromInvoice(currentEntity, src, {
      name: name.trim() || `${src.buyer.nameEn || "Customer"} — ${cadenceLabel(cadence).toLowerCase()}`,
      cadence,
      nextRunDate: start,
      autoSend,
    });
    await saveTemplate(t);
    toast.success("Recurring template created");
    setCreating(false);
    setSrcId("");
    setName("");
  };

  const generateNow = async (t: RecurringTemplate) => {
    if (!currentEntity) return;
    setBusyId(t.id);
    try {
      const inv = await makeInvoiceFromTemplate(currentEntity, t);
      await saveTemplate({ ...t, generatedCount: (t.generatedCount ?? 0) + 1, lastRunAt: new Date().toISOString() });
      toast.success("Draft created", { description: `${inv.number} is ready to review.` });
      router.push(`/invoices/${inv.id}`);
    } catch {
      toast.error("Couldn't generate");
    } finally {
      setBusyId(null);
    }
  };

  const toggleActive = async (t: RecurringTemplate, v: boolean) => {
    await saveTemplate({ ...t, active: v });
  };

  /**
   * Run every template that has fallen due, and say what stopped.
   *
   * An autosend finalises the draft it has just raised, and finalising is where
   * the customer's credit limit is checked — so a run can raise six invoices
   * and send four. It used to report the count and nothing else, which made the
   * two that credit control refused look exactly like two templates nobody had
   * set to autosend, and left the drafts sitting where nobody would think to
   * look for them.
   *
   * Each refusal is drawn in full below, on the document it belongs to, with
   * the override the other four doors have.
   */
  const runDue = async () => {
    setRunning(true);
    try {
      const run = await runRecurring();
      /* The invoice the run named, read back for the customer's name — the run
       * answers with a number, a reason and an id, which is what a report is
       * for, and the panel wants the name a person would recognise. */
      setRefusals(
        await Promise.all(
          run.notSent.map(async (r) => {
            const inv = (await getById("invoices", r.invoiceId)) as Invoice | undefined;
            return captureCreditRefusal(
              { id: r.invoiceId, number: r.number, buyer: { nameEn: inv?.buyer.nameEn ?? "" } },
              r.error,
            );
          }),
        ),
      );
      const stopped =
        run.notSent.length > 0
          ? `${run.notSent.length} stopped by credit control — the reasons are below.`
          : null;
      /* A run raises at most a fixed number of invoices per template, so a
       * template three months behind can finish a run still behind — and the
       * answer used to look exactly like one that had caught up. Saying so is
       * the difference between a schedule somebody trusts and one that quietly
       * stops producing. */
      const behind =
        run.stillBehind.length > 0
          ? `${run.stillBehind.length} template${run.stillBehind.length === 1 ? " is" : "s are"} still behind — run it again to continue.`
          : null;
      const description = [run.sent > 0 ? `${run.sent} sent automatically.` : null, stopped, behind]
        .filter(Boolean)
        .join(" ");
      const title = run.generated === 0 ? "Nothing due" : `Generated ${run.generated} invoice${run.generated === 1 ? "" : "s"}`;
      /* A run that stopped a sale is not a success, whatever else it managed.
       * Congratulating somebody on it is how the refusal below goes unread. */
      if (stopped || behind) toast.warning(title, { description });
      else toast.success(title, { description: description || undefined });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't run");
    } finally {
      setRunning(false);
    }
  };

  /**
   * Send one of the refused invoices, on a reason.
   *
   * The run itself takes a reason that covers every document it raises, and
   * that is no use here: nobody could have given it before seeing the refusal,
   * and a run that has already advanced its templates never revisits the drafts
   * it left behind. So each is sent from here through the same route the
   * invoice list and the fix-it queue use, which checks the grant that releases
   * credit holds against the entity before it takes the reason and writes the
   * override onto that invoice's own timeline.
   */
  const overrideSend = async (r: CreditRefusal, reason: string) => {
    const inv = (await getById("invoices", r.invoiceId)) as Invoice | undefined;
    if (!inv || !currentEntity) return;
    setOverriding(r.invoiceId);
    try {
      const sent = await sendInvoice(inv, currentEntity, { creditOverrideReason: reason });
      setRefusals((prev) => prev.filter((x) => x.invoiceId !== r.invoiceId));
      toast.warning(`${r.number} sent over a credit refusal`, {
        description:
          sent.exchangeStatus === "UNDELIVERABLE_NO_PARTICIPANT"
            ? `${r.customerName} isn't reachable on the network yet, so nothing was delivered. The override is on the timeline either way.`
            : gateway.simulated
              ? SIMULATED_SEND_NOTE
              : "The reason, the limit and the grounds are on the invoice's timeline.",
      });
    } catch (e) {
      if (refusedOnCredit(e)) {
        // Sentence and figures replaced together: the second refusal was
        // decided on a second reading of the gate, and half of each would be an
        // argument that does not add up.
        const again = await captureCreditRefusal(inv, e);
        setRefusals((prev) => prev.map((x) => (x.invoiceId === r.invoiceId ? again : x)));
      } else {
        toast.error(`${r.number} still couldn't be sent`, {
          description: e instanceof Error ? e.message : undefined,
        });
      }
    }
    setOverriding(null);
  };

  return (
    <div>
      <PageHeader
        title="Recurring invoices"
        description="Bill the same customers on a schedule — generate drafts to review, or auto-send them."
        icon={<Repeat />}
        actions={
          <>
            <Button variant="outline" icon={<CalendarClock />} loading={running} onClick={runDue}>
              Run due{dueCount > 0 ? ` (${dueCount})` : ""}
            </Button>
            <Button icon={<Plus />} onClick={() => setCreating(true)}>
              <span className="hidden sm:inline">New template</span>
            </Button>
          </>
        }
      />

      {templates.length === 0 ? (
        <EmptyState
          icon={<Repeat />}
          title="No recurring templates yet"
          description="Create one from an existing invoice to bill a customer weekly, monthly, quarterly or yearly."
          action={
            <Button icon={<Plus />} onClick={() => setCreating(true)}>
              New template
            </Button>
          }
        />
      ) : (
        <div className="grid gap-3">
          {templates.map((t, i) => {
            const total = t.lines.reduce((s, l) => s + l.lineNetMinor + l.lineVatMinor, 0);
            const due = t.active && isDue(t.nextRunDate);
            return (
              <motion.div key={t.id} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.03 }}>
                <Card>
                  <CardContent className="flex flex-wrap items-center gap-4 p-4">
                    <div className="flex size-11 items-center justify-center rounded-xl bg-primary/10 text-primary">
                      <Repeat className="size-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="truncate font-medium">{t.name}</p>
                        <Badge tone={t.active ? (due ? "gold" : "success") : "neutral"} size="sm" dot>
                          {t.active ? (due ? "Due now" : "Active") : "Paused"}
                        </Badge>
                        {t.autoSend && <Badge tone="info" size="sm">Auto-send</Badge>}
                      </div>
                      <p className="mt-0.5 text-sm text-muted-foreground">
                        {t.buyer.nameEn || "Customer"} · {cadenceLabel(t.cadence)} · {formatMoney(total, t.currency)}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Next: {formatDate(t.nextRunDate)}
                        {t.generatedCount ? ` · ${t.generatedCount} generated` : ""}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Switch checked={t.active} onCheckedChange={(v) => toggleActive(t, v)} aria-label="Active" />
                      <Button size="sm" variant="outline" icon={<Play />} loading={busyId === t.id} onClick={() => generateNow(t)}>
                        Generate
                      </Button>
                      <Button size="sm" variant="ghost" icon={<Trash2 />} onClick={() => setDeleting(t)} aria-label="Delete" />
                    </div>
                  </CardContent>
                </Card>
              </motion.div>
            );
          })}
        </div>
      )}

      {/* New template */}
      <Modal open={creating} onClose={() => setCreating(false)} title="New recurring template" size="md">
        <div className="space-y-4 p-5 sm:p-6">
          <div>
            <label className="text-sm font-medium">Base it on an invoice</label>
            <select value={srcId} onChange={(e) => setSrcId(e.target.value)} className={inputCls}>
              <option value="">Select an invoice…</option>
              {invoices.slice(0, 50).map((inv: Invoice) => (
                <option key={inv.id} value={inv.id}>
                  {inv.number || "Draft"} — {inv.buyer.nameEn || "Customer"} ({formatMoney(inv.totals.taxInclusiveMinor, inv.currency)})
                </option>
              ))}
            </select>
            <p className="mt-1 text-[11px] text-muted-foreground">Its buyer and line items become the template.</p>
          </div>
          <div>
            <label className="text-sm font-medium">Name</label>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Monthly retainer — Acme" className={inputCls} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-sm font-medium">Cadence</label>
              <select value={cadence} onChange={(e) => setCadence(e.target.value as RecurringCadence)} className={inputCls}>
                {CADENCES.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-sm font-medium">First run</label>
              <input type="date" value={start} onChange={(e) => setStart(e.target.value)} className={inputCls} />
            </div>
          </div>
          <div className="flex items-center justify-between rounded-lg bg-muted/50 p-3">
            <div className="flex items-center gap-2 text-sm">
              <Zap className="size-4 text-info" /> Auto-send when generated
            </div>
            <Switch checked={autoSend} onCheckedChange={setAutoSend} />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setCreating(false)}>
              Cancel
            </Button>
            <Button onClick={create}>Create template</Button>
          </div>
        </div>
      </Modal>

      {/* Which of the run's invoices credit control stopped, and what may be
          done about it without going hunting for the drafts. */}
      <CreditRefusalDialog
        open={refusals.length > 0}
        refusals={refusals}
        title={refusals.length === 1 ? "1 wasn't sent — credit" : `${refusals.length} weren't sent — credit`}
        lede="Each of these was raised and left as a draft. Nothing is wrong with the documents — each names a customer, a limit and the grant that can let it through."
        busyId={overriding}
        onOverride={(r, reason) => void overrideSend(r, reason)}
        onClose={() => setRefusals([])}
      />

      <ConfirmDialog
        open={Boolean(deleting)}
        onClose={() => setDeleting(null)}
        onConfirm={async () => {
          if (deleting) await deleteTemplate(deleting.id);
          toast.success("Template deleted");
          setDeleting(null);
        }}
        title="Delete this template?"
        description={`${deleting?.name} will stop generating invoices.`}
        confirmLabel="Delete"
        tone="destructive"
      />
    </div>
  );
}
