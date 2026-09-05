"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { motion } from "framer-motion";
import {
  Plus,
  Upload,
  Search,
  FileText,
  FileClock,
  Send,
  Download,
  MoreHorizontal,
  Trash2,
  Copy,
  Eye,
  BookOpen,
} from "lucide-react";
import { cn, formatDate } from "@/lib/utils";
import { formatMoney } from "@/lib/domain/money";
import { DOC_TYPE_LABEL } from "@/lib/domain/tax";
import { useAppState } from "@/lib/app-state";
import { useInvoices } from "@/hooks/use-entity-data";
import { deleteInvoice, refusedOnCredit, sendInvoice } from "@/lib/db/repo";
import { useGatewayMode } from "@/lib/gateway/mode";
import { SIMULATED_SEND_NOTE } from "@/lib/gateway/disclosure";
import {
  captureCreditRefusal,
  CreditRefusalDialog,
  type CreditRefusal,
} from "@/components/invoice/credit-refusal";
import {
  AR_CONTROL,
  isPostable,
  journalHref,
  ledgerProblem,
  postInvoiceToLedger,
  useSalesLedger,
  type SalesLedgerIndex,
} from "@/components/ledger/ar-posting";
import type { Invoice, LifecycleStatus } from "@/lib/domain/types";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/controls";
import { EmptyState } from "@/components/ui/empty-state";
import { Pagination, usePagination } from "@/components/ui/pagination";
import { Skeleton } from "@/components/ui/feedback";
import { InvoiceStatus, PaymentBadge } from "@/components/invoice/status";
import { Dropdown, DropdownItem, DropdownSeparator, DropdownTrigger } from "@/components/ui/dropdown";
import { ConfirmDialog } from "@/components/ui/modal";
import { toast } from "sonner";

type Filter = "all" | "draft" | "transit" | "completed" | "attention";

const FILTERS: { key: Filter; label: string; match: (s: LifecycleStatus) => boolean }[] = [
  { key: "all", label: "All", match: () => true },
  { key: "draft", label: "Drafts", match: (s) => s === "DRAFT" || s === "READY" },
  {
    key: "transit",
    label: "In transit",
    match: (s) => ["QUEUED", "SENDING", "SENT", "DELIVERED"].includes(s),
  },
  { key: "completed", label: "Completed", match: (s) => s === "COMPLETED" },
  { key: "attention", label: "Needs attention", match: (s) => s === "FAILED" },
];

export default function InvoicesPage() {
  const { currentEntity } = useAppState();
  const { invoices, loading } = useInvoices((i) => i.direction === "OUTBOUND");
  const router = useRouter();
  const [filter, setFilter] = React.useState<Filter>("all");
  const [q, setQ] = React.useState("");
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [busy, setBusy] = React.useState(false);
  const [confirmDelete, setConfirmDelete] = React.useState<Invoice | null>(null);
  /* What the last bulk send was refused on, kept per invoice so a batch of
   * twenty stopped on three says which three and lets each be answered here.
   * `overriding` is whichever of them is being sent again. */
  const [refusals, setRefusals] = React.useState<CreditRefusal[]>([]);
  const [overriding, setOverriding] = React.useState<string | null>(null);
  const gateway = useGatewayMode();

  /* Which of these have reached the books, read from the receivables control
   * account. The window opens at the oldest invoice on the screen, because a
   * general-ledger read is capped and a window wider than the question makes
   * the oldest answers "unknown" for nothing. */
  const ledgerFrom = React.useMemo(() => {
    let earliest: string | undefined;
    for (const i of invoices) {
      const day = i.issueDate?.slice(0, 10);
      if (day && (!earliest || day < earliest)) earliest = day;
    }
    return earliest;
  }, [invoices]);
  const ledger = useSalesLedger(
    invoices.length > 0 ? currentEntity?.id : undefined,
    ledgerFrom ? { from: ledgerFrom } : undefined,
  );

  const filtered = React.useMemo(() => {
    const f = FILTERS.find((x) => x.key === filter)!;
    const query = q.trim().toLowerCase();
    return invoices.filter(
      (i) =>
        f.match(i.lifecycleStatus) &&
        (!query ||
          i.number.toLowerCase().includes(query) ||
          i.buyer.nameEn.toLowerCase().includes(query)),
    );
  }, [invoices, filter, q]);

  const pg = usePagination(filtered, 10);

  React.useEffect(() => {
    pg.setPage(1);
    setSelected(new Set());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter, q]);

  const counts = React.useMemo(() => {
    const c: Record<Filter, number> = { all: 0, draft: 0, transit: 0, completed: 0, attention: 0 };
    for (const i of invoices) {
      for (const f of FILTERS) if (f.match(i.lifecycleStatus)) c[f.key]++;
    }
    return c;
  }, [invoices]);

  const pageIds = pg.pageItems.map((i) => i.id);
  const allSelected = pageIds.length > 0 && pageIds.every((id) => selected.has(id));
  const sendable = pg.pageItems.filter(
    (i) => selected.has(i.id) && (i.lifecycleStatus === "DRAFT" || i.lifecycleStatus === "READY"),
  );
  /* Selected documents that belong in the sales ledger and are not already
   * known to be there. An invoice whose state is unknown — the read did not
   * reach that far back — is included: posting is keyed on the invoice, so the
   * worst it can do is find the entry that already exists and say so. */
  const postable = pg.pageItems.filter(
    (i) => selected.has(i.id) && isPostable(i) && !ledger.index?.postings.has(i.id),
  );

  const toggleAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allSelected) pageIds.forEach((id) => next.delete(id));
      else pageIds.forEach((id) => next.add(id));
      return next;
    });
  };
  const toggleOne = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const bulkSend = async () => {
    if (!currentEntity || sendable.length === 0) return;
    setBusy(true);
    let ok = 0;
    /* Why a credit refusal is kept whole rather than counted.
     *
     * A send can be stopped by the credit gate, which the pipeline applies to
     * every draft that goes through it — and a credit refusal is not a document
     * fault: it is not in the fix-it queue, nothing in the invoice needs
     * correcting, and it names a customer, a limit and who may let it through.
     * Reporting it as "they have issues" would send somebody to the wrong
     * screen to look for a fault that is not there, so each one is collected
     * with the gate's own figures and answered in the dialog below.
     *
     * The batch is not abandoned at the first one. Nineteen sendable invoices
     * are not made unsendable by the twentieth customer's limit. */
    const refused: CreditRefusal[] = [];
    let firstProblem: string | null = null;
    for (const inv of sendable) {
      try {
        await sendInvoice(inv, currentEntity);
        ok++;
      } catch (e) {
        if (refusedOnCredit(e)) {
          refused.push(await captureCreditRefusal(inv, e));
          continue;
        }
        const issues = (e as { issues?: unknown }).issues;
        if (!issues && e instanceof Error) firstProblem ??= e.message;
      }
    }
    setBusy(false);
    setSelected(new Set());
    setRefusals(refused);
    /* What a send actually establishes. On a simulated gateway it establishes
     * nothing outside this deployment; on a live one the document has been
     * handed over and delivery and reporting are confirmed later by the
     * gateway's webhook, so "submitted" is as far as this moment goes. */
    if (ok > 0) {
      if (gateway.simulated) {
        toast.warning(`${ok} invoice${ok > 1 ? "s" : ""} — simulated, nothing transmitted`, {
          description: SIMULATED_SEND_NOTE,
        });
      } else {
        toast.success(`${ok} invoice${ok > 1 ? "s" : ""} submitted`, {
          description: "Delivery and reporting are confirmed by the gateway, not by this send.",
        });
      }
    }
    /* Counted apart from the credit refusals, which are not "issues" and are
     * being shown in full in the dialog rather than summarised in a toast. */
    const faulty = sendable.length - ok - refused.length;
    if (faulty > 0)
      toast.warning(`${faulty} couldn't be sent`, {
        description: firstProblem ?? "They have issues — see the fix-it queue.",
      });
  };

  /**
   * Send one of the refused invoices again, on a reason.
   *
   * The reason travels to the pipeline, which checks the grant against this
   * entity before it takes it and writes the override onto the invoice's own
   * timeline with the limit, the exposure and the grounds. So this offers the
   * box to everybody and lets the server decide: a refusal here comes back as
   * another answer for the same row rather than as a claim about who the person
   * is.
   */
  const overrideSend = async (r: CreditRefusal, reason: string) => {
    const inv = invoices.find((i) => i.id === r.invoiceId);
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
        // The new answer replaces the old one in place, sentence and figures
        // together: whoever tendered the reason is still standing in front of
        // this invoice, losing the grounds at the moment they are being read is
        // how somebody presses Send again, and a new sentence over the first
        // refusal's figures would be an argument that does not add up.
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

  /**
   * Put the selected invoices into the general ledger.
   *
   * One at a time rather than in one request, because there is no batch route
   * and because a failure on the fourth invoice must not decide anything about
   * the first three: each posting is its own entry and its own idempotency key.
   * The summary afterwards separates what was posted from what was already
   * there — the two are different facts, and reporting them as one would tell
   * somebody the books changed when they did not.
   */
  const bulkPost = async () => {
    if (postable.length === 0) return;
    setBusy(true);
    let posted = 0;
    let already = 0;
    let failed = 0;
    let firstProblem: string | null = null;
    for (const inv of postable) {
      try {
        const entry = await postInvoiceToLedger(inv.id);
        if (entry.alreadyPosted) already++;
        else posted++;
      } catch (e) {
        failed++;
        firstProblem ??= ledgerProblem(e);
      }
    }
    setBusy(false);
    setSelected(new Set());
    ledger.reload();
    if (posted > 0) {
      toast.success(`${posted} invoice${posted > 1 ? "s" : ""} posted to the ledger`, {
        description:
          already > 0
            ? `${already} ${already > 1 ? "were" : "was"} already on the books and ${already > 1 ? "were" : "was"} left alone.`
            : "Receivables, revenue and VAT output now carry them.",
      });
    } else if (already > 0) {
      toast(`${already} already on the books`, { description: "Nothing was posted again." });
    }
    if (failed > 0) {
      toast.error(`${failed} could not be posted`, { description: firstProblem ?? undefined });
    }
  };

  /** The same posting for one row, so fifty invoices need no fifty screens. */
  const postOne = async (inv: Invoice) => {
    try {
      const entry = await postInvoiceToLedger(inv.id);
      ledger.reload();
      if (entry.alreadyPosted) {
        toast(`${inv.number} was already on the books`, {
          description: `It is entry ${entry.reference}. Nothing was posted again.`,
        });
      } else {
        toast.success(`${inv.number} posted as ${entry.reference}`, {
          description: "Receivables, revenue and VAT output now carry it.",
        });
      }
    } catch (e) {
      toast.error(`${inv.number} could not be posted`, { description: ledgerProblem(e) });
    }
  };

  if (loading) return <ListSkeleton />;

  return (
    <div>
      <PageHeader
        title="Invoices"
        description="Everything you've issued, with live exchange and reporting status."
        actions={
          <>
            <Button variant="outline" icon={<Upload />} onClick={() => router.push("/uploads")}>
              <span className="hidden sm:inline">Import</span>
            </Button>
            <Dropdown align="end">
              <DropdownTrigger>
                <Button icon={<Plus />}>New invoice</Button>
              </DropdownTrigger>
              <div className="w-52">
                <DropdownItem icon={<FileText />} onSelect={() => router.push("/invoices/new")}>
                  Tax invoice
                </DropdownItem>
                <DropdownItem icon={<FileClock />} onSelect={() => router.push("/invoices/new?proforma=1")}>
                  Proforma invoice
                </DropdownItem>
              </div>
            </Dropdown>
          </>
        }
      />

      {invoices.length === 0 ? (
        <EmptyState
          icon={<FileText />}
          title="No invoices yet"
          description="Create your first compliant invoice, or import a spreadsheet to bring in many at once."
          action={
            <Button icon={<Plus />} onClick={() => router.push("/invoices/new")}>
              Create invoice
            </Button>
          }
          secondaryAction={
            <Button variant="outline" icon={<Upload />} onClick={() => router.push("/uploads")}>
              Import spreadsheet
            </Button>
          }
        />
      ) : (
        <>
          {/* Toolbar */}
          <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="no-scrollbar -mx-1 flex items-center gap-1.5 overflow-x-auto px-1">
              {FILTERS.map((f) => (
                <button
                  key={f.key}
                  onClick={() => setFilter(f.key)}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-medium transition-colors",
                    filter === f.key
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-card text-muted-foreground hover:text-foreground",
                  )}
                >
                  {f.label}
                  <span
                    className={cn(
                      "rounded-full px-1.5 text-xs tnum",
                      filter === f.key ? "bg-white/20" : "bg-muted",
                    )}
                  >
                    {counts[f.key]}
                  </span>
                </button>
              ))}
            </div>
            <div className="w-full sm:w-64">
              <Input
                leading={<Search />}
                placeholder="Search number or customer…"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </div>
          </div>

          {/* What the Ledger column can and cannot say. Both of these are the
              difference between "not posted" and "not known", and a column
              that quietly showed the first when it meant the second would send
              somebody to post an invoice that is already on the books. */}
          {ledger.error && (
            <div className="mb-3 rounded-xl border border-border bg-muted/40 px-4 py-2.5 text-sm text-muted-foreground">
              The ledger column is empty because the books could not be read: {ledger.error}
            </div>
          )}
          {ledger.index && !ledger.index.complete && (
            <div className="mb-3 rounded-xl border border-border bg-muted/40 px-4 py-2.5 text-sm text-muted-foreground">
              The last {ledger.index.read} of {ledger.index.movements} movements on account{" "}
              {AR_CONTROL} were read, so anything older shows as unknown rather than as unposted.
              Posting one of those is still safe — the ledger keeps a single entry per invoice.
            </div>
          )}

          {/* Bulk bar */}
          <motion.div
            initial={false}
            animate={{ height: selected.size > 0 ? "auto" : 0, opacity: selected.size > 0 ? 1 : 0 }}
            className="overflow-hidden"
          >
            {selected.size > 0 && (
              <div className="mb-3 flex flex-wrap items-center gap-3 rounded-xl border border-gold/25 bg-gold/[0.06] px-4 py-2.5">
                <span className="text-sm font-medium">{selected.size} selected</span>
                <div className="flex-1" />
                <Button
                  size="sm"
                  variant="gold"
                  icon={<Send />}
                  loading={busy}
                  disabled={sendable.length === 0}
                  onClick={bulkSend}
                >
                  Send {sendable.length > 0 ? sendable.length : ""}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  icon={<BookOpen />}
                  loading={busy}
                  disabled={postable.length === 0}
                  onClick={bulkPost}
                >
                  Post {postable.length > 0 ? postable.length : ""} to the ledger
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
                  Clear
                </Button>
              </div>
            )}
          </motion.div>

          {/* Table (desktop) */}
          <Card className="hidden overflow-hidden md:block">
            <table className="w-full">
              <thead>
                <tr className="border-b border-border text-xs uppercase tracking-wide text-muted-foreground">
                  <th className="w-10 py-3 ps-4">
                    <Checkbox checked={allSelected} onCheckedChange={toggleAll} />
                  </th>
                  <th className="py-3 text-start font-medium">Invoice</th>
                  <th className="py-3 text-start font-medium">Customer</th>
                  <th className="py-3 text-start font-medium">Issue date</th>
                  <th className="py-3 text-start font-medium">Status</th>
                  <th className="py-3 text-start font-medium">Ledger</th>
                  <th className="py-3 text-end font-medium">Amount</th>
                  <th className="w-12 py-3 pe-4" />
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {pg.pageItems.map((inv, idx) => (
                  <motion.tr
                    key={inv.id}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    transition={{ delay: idx * 0.02 }}
                    className={cn(
                      "group cursor-pointer transition-colors hover:bg-accent/50",
                      selected.has(inv.id) && "bg-gold/[0.04]",
                    )}
                    onClick={() => router.push(`/invoices/${inv.id}`)}
                  >
                    <td className="py-3 ps-4" onClick={(e) => e.stopPropagation()}>
                      <Checkbox checked={selected.has(inv.id)} onCheckedChange={() => toggleOne(inv.id)} />
                    </td>
                    <td className="py-3">
                      <div className="flex items-center gap-2.5">
                        <div className="flex size-8 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                          <FileText className="size-4" />
                        </div>
                        <div>
                          <p className="text-sm font-medium">{inv.number || "Untitled draft"}</p>
                          <p className="text-xs text-muted-foreground">{DOC_TYPE_LABEL[inv.docType]}</p>
                        </div>
                      </div>
                    </td>
                    <td className="py-3">
                      <p className="max-w-[180px] truncate text-sm">{inv.buyer.nameEn || "—"}</p>
                    </td>
                    <td className="py-3 text-sm text-muted-foreground tnum">
                      {formatDate(inv.issueDate)}
                    </td>
                    <td className="py-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <InvoiceStatus invoice={inv} size="sm" />
                        <PaymentBadge invoice={inv} size="sm" />
                      </div>
                    </td>
                    <td className="py-3" onClick={(e) => e.stopPropagation()}>
                      <LedgerCell inv={inv} index={ledger.index} loading={ledger.loading} />
                    </td>
                    <td className="py-3 text-end text-sm font-semibold tnum">
                      {formatMoney(inv.totals.taxInclusiveMinor, inv.currency)}
                    </td>
                    <td className="py-3 pe-4" onClick={(e) => e.stopPropagation()}>
                      <RowMenu
                        inv={inv}
                        posted={ledger.index?.postings.has(inv.id) ?? false}
                        onPost={() => postOne(inv)}
                        onDelete={() => setConfirmDelete(inv)}
                      />
                    </td>
                  </motion.tr>
                ))}
              </tbody>
            </table>
          </Card>

          {/* Cards (mobile) */}
          <div className="space-y-2.5 md:hidden">
            {pg.pageItems.map((inv) => (
              <Link key={inv.id} href={`/invoices/${inv.id}`}>
                <Card className="flex items-center gap-3 p-3.5 active:scale-[0.99]">
                  <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground">
                    <FileText className="size-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <p className="truncate text-sm font-semibold">{inv.number || "Untitled"}</p>
                      <p className="shrink-0 text-sm font-semibold tnum">
                        {formatMoney(inv.totals.taxInclusiveMinor, inv.currency)}
                      </p>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <p className="truncate text-xs text-muted-foreground">
                        {inv.buyer.nameEn || "No customer"}
                      </p>
                      <span className="flex items-center gap-1.5">
                        {/* The reference is text rather than a link here: the
                            whole card is already a link to the invoice, and a
                            link inside a link is not a thing a browser can do. */}
                        <LedgerCell inv={inv} index={ledger.index} loading={ledger.loading} plain />
                        <InvoiceStatus invoice={inv} size="sm" />
                      </span>
                    </div>
                  </div>
                </Card>
              </Link>
            ))}
          </div>

          {filtered.length === 0 && (
            <div className="py-12 text-center text-sm text-muted-foreground">
              No invoices match your filters.
            </div>
          )}

          <div className="mt-5">
            <Pagination
              page={pg.page}
              pageCount={pg.pageCount}
              onPage={pg.setPage}
              pageSize={pg.pageSize}
              onPageSize={pg.setPageSize}
              rangeStart={pg.rangeStart}
              rangeEnd={pg.rangeEnd}
              total={pg.total}
              itemLabel="invoices"
            />
          </div>
        </>
      )}

      {/* Which of the batch stopped on credit, and what may be done about it
          without leaving this screen. */}
      <CreditRefusalDialog
        open={refusals.length > 0}
        refusals={refusals}
        title={refusals.length === 1 ? "1 wasn't sent — credit" : `${refusals.length} weren't sent — credit`}
        lede="Nothing is wrong with these documents. Each names a customer, a limit and the grant that can let it through."
        busyId={overriding}
        onOverride={(r, reason) => void overrideSend(r, reason)}
        onClose={() => setRefusals([])}
      />

      <ConfirmDialog
        open={Boolean(confirmDelete)}
        onClose={() => setConfirmDelete(null)}
        onConfirm={async () => {
          if (confirmDelete) {
            await deleteInvoice(confirmDelete.id);
            toast.success("Draft deleted");
          }
          setConfirmDelete(null);
        }}
        title="Delete this draft?"
        description={
          <>
            <span className="font-medium text-foreground">{confirmDelete?.number || "This draft"}</span>{" "}
            will be permanently removed. This can't be undone.
          </>
        }
        confirmLabel="Delete draft"
        tone="destructive"
      />
    </div>
  );
}

/**
 * Whether this document is in the sales ledger, in one cell.
 *
 * Four different things, and they are deliberately four rather than two. A
 * document that never posts — a draft, a proforma, a cancelled one — says
 * nothing at all; a read that has not answered yet says nothing either; an
 * invoice the read did not reach is unknown; and only an invoice the read
 * covered and did not find is "not posted".
 */
function LedgerCell({
  inv,
  index,
  loading,
  plain,
}: {
  inv: Invoice;
  index: SalesLedgerIndex | null;
  loading: boolean;
  /** Render the reference as text — for the mobile card, which is itself a link. */
  plain?: boolean;
}) {
  if (!isPostable(inv)) return <span className="text-xs text-muted-foreground">—</span>;
  if (loading || !index) return <span className="text-xs text-muted-foreground">…</span>;

  const posted = index.postings.get(inv.id);
  if (posted) {
    const label = posted.reversed ? `${posted.reference} · reversed` : posted.reference;
    return plain ? (
      <span className="text-xs font-medium tnum">{label}</span>
    ) : (
      <Link
        href={journalHref(posted.entryId)}
        className="text-xs font-medium tnum underline-offset-4 hover:underline"
      >
        {label}
      </Link>
    );
  }
  if (!index.complete) {
    return (
      <Badge tone="neutral" size="sm" title={`Older than the movements read on account ${AR_CONTROL}.`}>
        Unknown
      </Badge>
    );
  }
  return (
    <Badge tone="warning" size="sm">
      Not posted
    </Badge>
  );
}

function RowMenu({
  inv,
  posted,
  onPost,
  onDelete,
}: {
  inv: Invoice;
  posted: boolean;
  onPost: () => void;
  onDelete: () => void;
}) {
  const router = useRouter();
  return (
    <Dropdown align="end">
      <DropdownTrigger>
        <button
          className="inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-ring group-hover:opacity-100"
          aria-label="Actions"
        >
          <MoreHorizontal className="size-4" />
        </button>
      </DropdownTrigger>
      <div className="w-44">
        <DropdownItem icon={<Eye />} onSelect={() => router.push(`/invoices/${inv.id}`)}>
          View
        </DropdownItem>
        {inv.lifecycleStatus === "DRAFT" && (
          <DropdownItem icon={<FileText />} onSelect={() => router.push(`/invoices/new?from=${inv.id}`)}>
            Edit
          </DropdownItem>
        )}
        {isPostable(inv) && !posted && (
          <DropdownItem icon={<BookOpen />} onSelect={onPost}>
            Post to the ledger
          </DropdownItem>
        )}
        <DropdownItem icon={<Copy />} onSelect={() => router.push(`/invoices/new?duplicate=${inv.id}`)}>
          Duplicate
        </DropdownItem>
        <DropdownItem icon={<Download />} onSelect={() => toast("PDF export", { description: "Rendered from the same template as the preview." })}>
          Download PDF
        </DropdownItem>
        {inv.lifecycleStatus === "DRAFT" && (
          <>
            <DropdownSeparator />
            <DropdownItem icon={<Trash2 />} tone="destructive" onSelect={onDelete}>
              Delete
            </DropdownItem>
          </>
        )}
      </div>
    </Dropdown>
  );
}

function ListSkeleton() {
  return (
    <div>
      <Skeleton className="h-9 w-48" />
      <Skeleton className="mt-2 h-5 w-72" />
      <div className="mt-6 flex gap-2">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-9 w-24 rounded-full" />
        ))}
      </div>
      <Skeleton className="mt-4 h-96 rounded-2xl" />
    </div>
  );
}
