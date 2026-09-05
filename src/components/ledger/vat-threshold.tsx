"use client";

import * as React from "react";
import { Figure, Panel } from "./primitives";

/**
 * Whether this business has to be registered for VAT at all.
 *
 * The registration panel above records a registration; this says whether one
 * is required, which is the question that comes first and had no screen. The
 * measure is Article 13's and not the accounts': the previous twelve months,
 * counted on the day it is asked, so it can be crossed in the middle of a
 * quarter by a business whose financial year says nothing is unusual. The
 * attention list has warned on it since it was written and pointed here for
 * the detail — and there was none to point at.
 *
 * Everything below is the server's answer read back. The standing in
 * particular is NOT re-derived from the figures on this side: two
 * implementations of "over the threshold" is one more than a product can hold
 * honestly, and the one that matters is the one the attention list and the
 * deadline clock already run on.
 */

export type RegistrationStanding =
  | "registered"
  | "over_mandatory"
  | "approaching_mandatory"
  | "over_voluntary"
  | "below";

/** `registrationThreshold` as the VAT route serves it. */
export interface ThresholdRead {
  from: string;
  to: string;
  currency: string;
  registered: boolean;
  trn: string | null;
  /** Null for a registered entity: not measured, which is not a nil — see below. */
  suppliesMinor: string | null;
  concernedMinor: string | null;
  totalMinor: string | null;
  mandatoryMinor: string;
  voluntaryMinor: string;
  standing: RegistrationStanding;
  crossedOn: string | null;
  crossedTotalMinor: string | null;
  applyBy: string | null;
  currencyDiffers: boolean;
}

/**
 * The five standings, in words and in a chip.
 *
 * `over_mandatory` is the only one that carries the bad tone: it is the one
 * where something is owed to the Authority and a deadline has already started
 * running. Being close to the threshold is a warning, and being over the
 * voluntary one is neither — registering there is a choice, and a chip that
 * shouted about it would teach everybody to ignore the chip that matters.
 */
const STANDING: Record<RegistrationStanding, { chip: string; tone: string }> = {
  registered: { chip: "registered", tone: "sw-chip-ok" },
  over_mandatory: { chip: "registration required", tone: "sw-chip-bad" },
  approaching_mandatory: { chip: "close to the threshold", tone: "sw-chip-warn" },
  over_voluntary: { chip: "may register", tone: "" },
  below: { chip: "below both thresholds", tone: "" },
};

/** Whole days between two ISO days, which is all the lateness sentence needs. */
const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/**
 * A figure that was never measured, said as that rather than as a nought.
 *
 * The distinction is the whole reason the module returns null here: a
 * registered business has not supplied nothing, it has an answered question
 * and an unread ledger. Printing 0.00 would be the screen inventing a fact.
 */
function NotMeasured() {
  return (
    <span className="sw-zero" title="The ledger was not read for this — see the note below">
      not measured
    </span>
  );
}

export function ThresholdPanel({ t, today }: { t: ThresholdRead; today: string }) {
  const { chip, tone } = STANDING[t.standing];
  /* How late the application already is, or null where it is not. The day it
   * was due is the server's; the day it is now is the browser's, and the
   * subtraction is the only arithmetic this panel does. */
  const lateBy = t.applyBy !== null && today > t.applyBy ? daysBetween(t.applyBy, today) : null;

  return (
    <Panel className="mb-4 overflow-hidden">
      <div
        className="flex flex-wrap items-center gap-2 border-b px-3 py-2"
        style={{ borderColor: "var(--sw-line)", background: "var(--sw-surface-2)" }}
      >
        <span className="sw-label">Registration threshold</span>
        <span className={`sw-chip ${tone}`} data-testid="threshold-standing">{chip}</span>
        {/* The window, only where there is one. A registered entity's ledger is
            not read at all, so naming twelve months it was not measured over
            would dress a blank in the clothes of a figure. */}
        {t.registered ? null : (
          <span className="sw-sub ms-auto" data-testid="threshold-window">
            {t.from} to {t.to}
          </span>
        )}
      </div>

      <div className="p-3">
        <div className="grid gap-4 sm:grid-cols-3">
          <Stat
            label="Taxable supplies, twelve months"
            value={
              t.totalMinor === null
                ? <NotMeasured />
                : <span data-testid="threshold-total">
                    <Figure minor={t.totalMinor} currency={t.currency} zero="zero" colour={false} />
                  </span>
            }
          />
          <Stat
            label="Mandatory threshold"
            value={<Figure minor={t.mandatoryMinor} currency="AED" zero="zero" colour={false} />}
          />
          <Stat
            label="Voluntary threshold"
            value={<Figure minor={t.voluntaryMinor} currency="AED" zero="zero" colour={false} />}
          />
        </div>

        {t.registered ? (
          <p className="sw-sub mt-3" style={{ maxWidth: "80ch" }} data-testid="threshold-registered">
            A registration is in force{t.trn ? <> under TRN <span className="sw-code">{t.trn}</span></> : null}, so
            whether one is required is a question that has been answered and the ledger was not read to answer it
            again. The figure above is missing rather than nil: this business has not supplied nothing over the last
            twelve months, it has simply not been measured. Record a deregistration in the panel above and the
            measure starts again from the day it takes effect — giving up a registration puts a business back on the
            near side of the threshold, not outside it.
          </p>
        ) : (
          <>
            <p className="sw-sub mt-3" style={{ maxWidth: "80ch" }} data-testid="threshold-composition">
              Over {t.from} to {t.to} that is{" "}
              <Figure minor={t.suppliesMinor} currency={t.currency} zero="zero" colour={false} /> of taxable supplies
              made
              {BigInt(t.concernedMinor ?? "0") === 0n ? null : (
                <>
                  {" "}and <Figure minor={t.concernedMinor} currency={t.currency} zero="zero" colour={false} /> of
                  goods and services bought from abroad and self-accounted, which Article 19(2) counts towards the
                  same threshold
                </>
              )}
              . Exempt and out-of-scope supplies are not taxable supplies and are not in it. Neither is a sale of
              capital assets, which Article 20 excludes and which these books cannot tell apart from trading
              revenue, nor supplies expected in the next thirty days, which cross the threshold in their own right
              and are a fact about the order book rather than about the ledger.
            </p>

            {t.crossedOn !== null && (
              <p className="sw-sub mt-2" style={{ maxWidth: "80ch" }} data-testid="threshold-crossed">
                The twelve months to {t.crossedOn} came to{" "}
                <Figure minor={t.crossedTotalMinor} currency={t.currency} zero="zero" colour={false} />, over the
                mandatory threshold. Article 13 of Federal Decree-Law 8/2017 requires registration once the previous
                twelve months exceed it, and the application has to reach the FTA within thirty days of the day it
                does — by <strong>{t.applyBy}</strong>
                {lateBy === null ? null : <>, which was {lateBy} {lateBy === 1 ? "day" : "days"} ago</>}
                . Registering late does not move the liability: tax is due on supplies made from the day the
                registration should have taken effect, and it cannot be added to invoices already sent. That day is
                the earliest this ledger can show rather than necessarily the day it happened — books that begin
                after a crossing, or a crossing older than the two years looked back over, cannot produce a day they
                do not hold.
              </p>
            )}

            {t.standing === "approaching_mandatory" && (
              <p className="sw-sub mt-2" style={{ maxWidth: "80ch" }} data-testid="threshold-approaching">
                Nothing is required yet, and no twelve months in the last two years has been over the threshold. The
                test moves with the day it is asked on rather than with a financial year or a tax period, so one
                month like the last one crosses it — and the thirty days to apply then run from the day it does.
              </p>
            )}

            {t.standing === "over_voluntary" && (
              <p className="sw-sub mt-2" style={{ maxWidth: "80ch" }} data-testid="threshold-voluntary">
                Registration is available and is a choice, not an obligation: the last twelve months are over the
                voluntary threshold and under the mandatory one. A registered business charges tax on its supplies
                and recovers it on its costs, so which way round it comes out depends on who it sells to.
              </p>
            )}

            {t.currencyDiffers && (
              <p className="sw-sub mt-2" style={{ maxWidth: "80ch" }} data-testid="threshold-currency">
                These books are kept in {t.currency} and both thresholds are dirham figures, so the figure above and
                the two beside it are not directly comparable and the standing is not a conclusion. Work the twelve
                months out in dirhams before acting on it.
              </p>
            )}
          </>
        )}
      </div>
    </Panel>
  );
}

function Stat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <div className="sw-label">{label}</div>
      <div className="mt-0.5 text-[1.0625rem] font-semibold tabular-nums">{value}</div>
    </div>
  );
}
