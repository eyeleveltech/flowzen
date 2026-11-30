'use client';

/**
 * Editing a team member's own details.
 *
 * Nothing could change them. The member list offered access, kit, a password
 * link and switching the account off — so a misspelled name, or somebody who
 * changed theirs, stayed wrong for ever, and a department typed once as
 * "Video & Production" could never become "Video / Production" without an
 * admin going to the database.
 *
 * Access and permissions stay in their own modal. They are a different
 * decision, made by different people at different times, and putting a role
 * dropdown beside a name field invites changing one while meaning the other.
 *
 * The email is the login. A typo locks somebody out, so the server checks it
 * against every other account and answers with the name of whoever already
 * has it rather than a constraint error.
 */

import { useState } from 'react';
import toast from 'react-hot-toast';
import { api, ApiError } from '@/lib/api-v2';
import { useDepartments } from '@/hooks/queries';
import { Modal, ModalBody, ModalFooter } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Field, FieldSelect } from '@/components/ui/field';
import { MultiSelect } from '@/components/ui/multi-select';
import { ErrorNote } from '@/components/ui/empty-state';
import { useIsAdmin } from '@/components/work/PaidInvoiceLock';

type Member = {
  id: string;
  name: string;
  email?: string | null;
  departmentId?: string | null;
  /** The other departments they also work in (Departments Plan 5). Absent: not known here. */
  alsoIn?: { id: string }[] | string[];
  /** Sent to admins only; absent for everybody else. */
  monthlyCost?: number | string | null;
};

export function EditMemberModal({
  member,
  onConfirm,
  onCancel,
}: {
  member: Member;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(member.name ?? '');
  const [email, setEmail] = useState(member.email ?? '');
  const [departmentId, setDepartmentId] = useState(member.departmentId ?? '');
  /*
   * "Also works in" (Departments Plan 5): other departments besides the main
   * one. Somebody in Design who also edits video is in both — their Video work
   * shows under Video, and the Video head sees them.
   */
  const startAlso = (member.alsoIn ?? []).map((d) => (typeof d === 'string' ? d : d.id));
  const [alsoIn, setAlsoIn] = useState<string[]>(startAlso);
  const knowsAlso = member.alsoIn !== undefined;
  /*
   * What this person costs the company a month. There was nowhere to enter it:
   * everybody was invited at ₹0, so payroll, the Forecast and profit all
   * counted the team as free. Admins only, like the figure itself.
   */
  const admin = useIsAdmin();
  const startCost = Number(member.monthlyCost ?? 0);
  const [monthlyCost, setMonthlyCost] = useState(startCost > 0 ? String(startCost) : '');
  // The department records, by id — a rename in Settings shows here at once.
  const { departments } = useDepartments();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /*
   * Required: everybody is in a department. Somebody not yet placed starts on
   * "Choose a department…" and cannot be saved until they are.
   */
  const options = departments.map((d) => ({ value: d.id, label: d.name }));

  const costValue = monthlyCost.trim() === '' ? 0 : Number(monthlyCost);
  const costValid = Number.isFinite(costValue) && costValue >= 0;
  const canSave = Boolean(name.trim()) && Boolean(email.trim()) && Boolean(departmentId) && costValid && !busy;

  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      await api.users.update(member.id, {
        name: name.trim(),
        email: email.trim(),
        departmentId,
        // The main one is never an extra too: picking it as main takes it out.
        ...(knowsAlso ? { alsoIn: alsoIn.filter((d) => d !== departmentId) } : {}),
        // Only when an admin changed it — never a 0 written over a figure they cannot see.
        ...(admin && costValue !== startCost ? { monthlyCost: costValue } : {}),
      } as never);
      toast.success(`${name.trim()} updated`);
      onConfirm();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save these changes');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open title={`Edit ${member.name}`} description="Their own details — access is set separately." onClose={onCancel} size="md">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (canSave) void save();
        }}
      >
        <ModalBody className="space-y-4">
          {error && <ErrorNote onDismiss={() => setError(null)}>{error}</ErrorNote>}

          <Field label="Name" value={name} onChange={setName} disabled={busy} required />
          <Field
            label="Email"
            type="email"
            value={email}
            onChange={setEmail}
            disabled={busy}
            required
            hint="This is how they sign in."
          />
          <FieldSelect
            label="Department"
            value={departmentId}
            onChange={setDepartmentId}
            options={[{ value: '', label: 'Choose a department…' }, ...options]}
            disabled={busy}
            required
          />
          {knowsAlso && (
            <div>
              <span className="eyebrow mb-1.25 block">Also works in</span>
              <MultiSelect
                options={options.filter((o) => o.value !== departmentId)}
                value={alsoIn.filter((d) => d !== departmentId)}
                onChange={setAlsoIn}
                placeholder="No other department"
                showSelectAll={false}
                ariaLabel="Also works in"
              />
              <p className="mt-1 text-micro text-secondary">
                Other departments they work in besides their main one. Their work for those shows there, and those heads
                see them.
              </p>
            </div>
          )}
          {admin && (
            <Field
              label="Monthly cost to the company (₹)"
              type="number"
              value={monthlyCost}
              onChange={setMonthlyCost}
              disabled={busy}
              placeholder="e.g. 45000"
              hint="Salary and anything else they cost a month (yearly CTC ÷ 12). Only admins see it. Payroll, the Forecast and profit use it."
            />
          )}
        </ModalBody>

        <ModalFooter>
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!canSave}>
            Save
          </Button>
        </ModalFooter>
      </form>
    </Modal>
  );
}
