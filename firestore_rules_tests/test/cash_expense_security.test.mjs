import {after, before, beforeEach, test} from 'node:test';
import {assertFails, assertSucceeds, initializeTestEnvironment} from '@firebase/rules-unit-testing';
import {Timestamp, deleteDoc, doc, setDoc, serverTimestamp, updateDoc, writeBatch} from 'firebase/firestore';
import {readFile} from 'node:fs/promises';

const projectId = 'demo-store-collection-expenses';
const timestamp = Timestamp.fromMillis(1_780_000_000_000);
let environment;

before(async () => {
  const rules = await readFile(new URL('../../firestore.rules', import.meta.url), 'utf8');
  environment = await initializeTestEnvironment({projectId, firestore: {rules}});
});
after(async () => environment.cleanup());

beforeEach(async () => {
  await environment.clearFirestore();
  await environment.withSecurityRulesDisabled(async (context) => {
    const database = context.firestore();
    for (const [uid, role, branchId] of [
      ['manager-a', 'manager', 'branch-a'], ['manager-b', 'manager', 'branch-b'],
      ['collector-a', 'collector', ''], ['accountant-a', 'accountant', ''], ['employee-a', 'employee', 'branch-a'],
    ]) {
      await setDoc(doc(database, 'users', uid), {role, isActive: true, mustChangePassword: false, ...(branchId ? {branchId} : {})});
    }
    await setDoc(doc(database, 'branches', 'branch-a'), {branch_code: 'AA'});
    await setDoc(doc(database, 'cash_expense_requests', 'expense-1'), expense());
  });
});

test('general manager creates administration-funded expenses directly for accounting', async () => {
  const direct = {
    ...expense(), id: 'admin-expense', created_by: 'collector-a',
    funding_source: 'administration', status: 'pendingAccountingApproval',
    reviewed_by: 'collector-a', reviewed_at: serverTimestamp(),
    created_at: serverTimestamp(), last_updated: serverTimestamp(),
  };
  await assertSucceeds(setDoc(doc(db('collector-a'), 'cash_expense_requests', 'admin-expense'), direct));
  await assertFails(setDoc(doc(db('manager-a'), 'cash_expense_requests', 'forged'), {...direct, created_by: 'manager-a'}));
  await assertFails(setDoc(doc(db('accountant-a'), 'cash_expense_requests', 'forged'), {...direct, created_by: 'accountant-a'}));
  await assertFails(setDoc(doc(db('collector-a'), 'cash_expense_requests', 'missing-branch'), {...direct, branch_id: 'missing'}));
  await assertFails(setDoc(doc(db('collector-a'), 'cash_expense_requests', 'forged-approval'), {...direct, approved_by: 'accountant-a'}));
  await assertSucceeds(updateDoc(doc(db('accountant-a'), 'cash_expense_requests', 'admin-expense'), {
    status: 'approvedByAccountant', accounting_reference: 'ACC-1', approved_by: 'accountant-a',
    approved_at: serverTimestamp(), last_updated: serverTimestamp(), history: history(),
  }));
});

test('general manager can create and increment the selected branch counter with the expense', async () => {
  const database = db('collector-a');
  const counter = doc(database, 'cash_expense_request_counters', 'branch-a');
  const create = writeBatch(database);
  create.set(counter, {branch_id: 'branch-a', branch_code: 'AA', next_number: 2,
    last_request_number: 'AA0001', last_updated: serverTimestamp()});
  create.set(doc(database, 'cash_expense_requests', 'admin-counter-test'), {
    ...expense(), id: 'admin-counter-test', created_by: 'collector-a', funding_source: 'administration',
    status: 'pendingAccountingApproval', reviewed_by: 'collector-a', reviewed_at: serverTimestamp(),
    created_at: serverTimestamp(), last_updated: serverTimestamp(),
  });
  await assertSucceeds(create.commit());
  await assertSucceeds(updateDoc(counter, {next_number: 3, last_request_number: 'AA0002', last_updated: serverTimestamp()}));
  await assertFails(updateDoc(counter, {next_number: 40, last_updated: serverTimestamp()}));
});

test('administration-funded expenses require only actual participants for edits', async () => {
  await environment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'cash_expense_requests', 'admin-expense'), {
      ...expense({status: 'pendingAccountingApproval'}), id: 'admin-expense',
      created_by: 'collector-a', reviewed_by: 'collector-a', funding_source: 'administration',
    });
  });
  const reference = doc(db('collector-a'), 'cash_expense_requests', 'admin-expense');
  await assertSucceeds(updateDoc(reference, {
    title: 'Edited by creator', requested_amount: 12, approved_amount: 12,
    last_updated: serverTimestamp(), history: history(),
  }));
  await assertFails(updateDoc(doc(db('manager-a'), 'cash_expense_requests', 'admin-expense'), {
    title: 'Forbidden manager edit', requested_amount: 12, approved_amount: 12,
    last_updated: serverTimestamp(), history: history(),
  }));
  const proposal = editProposal({amount: 12});
  await assertSucceeds(updateDoc(doc(db('accountant-a'), 'cash_expense_requests', 'admin-expense'), {
    status: 'editPendingApprovals', previous_status: 'pendingAccountingApproval',
    edit_request: editRequest({requiredParties: ['general_manager'], party: 'accountant', proposal}),
    edit_approvals: {}, last_updated: serverTimestamp(), history: history(),
  }));
  await assertSucceeds(updateDoc(reference, {
    status: 'pendingAccountingApproval', title: proposal.title, description: proposal.description,
    requested_amount: proposal.requested_amount, approved_amount: proposal.approved_amount,
    currency: proposal.currency, expense_date: proposal.expense_date, manager_notes: proposal.manager_notes,
    edit_approvals: {general_manager: approval('collector-a', 'collector')},
    last_updated: serverTimestamp(), history: history(),
  }));
});

test('after accounting, administration expense edits require the general manager and accountant only', async () => {
  await environment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'cash_expense_requests', 'admin-completed'), {
      ...expense({status: 'approvedByAccountant'}), id: 'admin-completed',
      created_by: 'collector-a', reviewed_by: 'collector-a', approved_by: 'accountant-a',
      funding_source: 'administration', accounting_reference: 'ACC-1',
    });
  });
  const proposal = editProposal({amount: 15});
  await assertSucceeds(updateDoc(doc(db('collector-a'), 'cash_expense_requests', 'admin-completed'), {
    status: 'editPendingApprovals', previous_status: 'approvedByAccountant',
    edit_request: editRequest({requiredParties: ['general_manager', 'accountant'], party: 'general_manager', proposal}),
    edit_approvals: {general_manager: approval('collector-a', 'collector')},
    last_updated: serverTimestamp(), history: history(),
  }));
  await assertSucceeds(updateDoc(doc(db('accountant-a'), 'cash_expense_requests', 'admin-completed'), {
    status: 'approvedByAccountant', title: proposal.title, description: proposal.description,
    requested_amount: proposal.requested_amount, approved_amount: proposal.approved_amount,
    currency: proposal.currency, expense_date: proposal.expense_date, manager_notes: proposal.manager_notes,
    edit_approvals: {general_manager: approval('collector-a', 'collector'), accountant: approval('accountant-a', 'accountant')},
    last_updated: serverTimestamp(), history: history(),
  }));
});

function db(uid) { return environment.authenticatedContext(uid).firestore(); }
function history() { return [{action: 'created', actor_role: 'manager', timestamp}]; }
function expense({status = 'pendingGeneralManagerReview'} = {}) {
  return {
    id: 'expense-1', request_number: 'AA0001', branch_id: 'branch-a', branch_name: 'A',
    title: 'Expense', description: 'Operational', requested_amount: 10, approved_amount: 10,
    currency: 'YER', status, created_by: 'manager-a', created_at: timestamp,
    last_updated: timestamp, history: history(),
  };
}

test('only the assigned branch manager can create an expense request', async () => {
  const created = {...expense(), id: 'expense-2', request_number: 'AA0002', created_at: serverTimestamp(), last_updated: serverTimestamp()};
  await assertSucceeds(setDoc(doc(db('manager-a'), 'cash_expense_requests', 'expense-2'), created));
  await assertFails(setDoc(doc(db('manager-b'), 'cash_expense_requests', 'expense-3'), {
    ...created, id: 'expense-3', created_by: 'manager-b',
  }));
});

test('general manager approval and rejection are state- and actor-bound', async () => {
  await assertSucceeds(updateDoc(doc(db('collector-a'), 'cash_expense_requests', 'expense-1'), {
    status: 'rejectedByGeneralManager', rejection_reason: 'Missing evidence', general_manager_notes: 'Missing evidence',
    reviewed_by: 'collector-a', reviewed_at: serverTimestamp(), last_updated: serverTimestamp(), history: history(),
  }));
  await assertFails(updateDoc(doc(db('accountant-a'), 'cash_expense_requests', 'expense-1'), {
    status: 'approvedByAccountant', approved_by: 'accountant-a', approved_at: serverTimestamp(),
    accounting_reference: 'A-1', last_updated: serverTimestamp(), history: history(),
  }));
});

test('the manager invoice decision and accountant final approval remain allowed in order', async () => {
  await assertSucceeds(updateDoc(doc(db('collector-a'), 'cash_expense_requests', 'expense-1'), {
    status: 'pendingInvoiceAttachment', title: 'Reviewed expense', description: 'Reviewed', approved_amount: 9,
    reviewed_by: 'collector-a', reviewed_at: serverTimestamp(), last_updated: serverTimestamp(), history: history(),
  }));
  await assertSucceeds(updateDoc(doc(db('manager-a'), 'cash_expense_requests', 'expense-1'), {
    status: 'pendingAccountingApproval', invoice_notes: 'No attachment available',
    invoice_approved_by: 'manager-a', invoice_approved_at: serverTimestamp(), last_updated: serverTimestamp(), history: history(),
  }));
  await assertSucceeds(updateDoc(doc(db('accountant-a'), 'cash_expense_requests', 'expense-1'), {
    status: 'approvedByAccountant', accounting_reference: 'ACC-1', approved_by: 'accountant-a',
    approved_at: serverTimestamp(), last_updated: serverTimestamp(), history: history(),
  }));
});

test('wrong-branch writes and all hard deletes are denied', async () => {
  await assertFails(updateDoc(doc(db('manager-b'), 'cash_expense_requests', 'expense-1'), {
    status: 'pendingAccountingApproval', invoice_approved_by: 'manager-b', invoice_approved_at: serverTimestamp(),
    last_updated: serverTimestamp(), history: history(),
  }));
  await assertFails(deleteDoc(doc(db('manager-a'), 'cash_expense_requests', 'expense-1')));
});

function editProposal({title = 'Edited expense', amount = 15} = {}) {
  return {
    title, description: 'Edited details', requested_amount: amount,
    approved_amount: amount, currency: 'YER', manager_notes: 'Edited note',
    expense_date: timestamp,
    invoice_attachment_action: 'keep',
  };
}

function editRequest({requiredParties, party = 'manager', proposal = editProposal()} = {}) {
  return {
    reason: 'Correct the amount', requested_by: `${party === 'manager' ? 'manager-a' : party === 'general_manager' ? 'collector-a' : 'accountant-a'}`,
    requested_by_name: party, requested_role: party === 'general_manager' ? 'collector' : party,
    requested_party: party, requested_at: timestamp, required_parties: requiredParties, proposal,
  };
}

function approval(uid, role, approved = true) {
  return {approved, actor_id: uid, actor_role: role, decided_at: timestamp};
}

test('manager can directly edit the full expense data before General Manager review', async () => {
  await assertSucceeds(updateDoc(doc(db('manager-a'), 'cash_expense_requests', 'expense-1'), {
    title: 'Directly edited', description: 'Updated before review', requested_amount: 12,
    approved_amount: 12, currency: 'SAR', manager_notes: 'Updated note',
    last_updated: serverTimestamp(), history: history(),
  }));
  await assertFails(updateDoc(doc(db('manager-b'), 'cash_expense_requests', 'expense-1'), {
    title: 'Forbidden', requested_amount: 12, approved_amount: 12,
    last_updated: serverTimestamp(), history: history(),
  }));
});

test('only parties who actually reviewed the expense must approve its proposed edit', async () => {
  await assertSucceeds(updateDoc(doc(db('collector-a'), 'cash_expense_requests', 'expense-1'), {
    status: 'pendingInvoiceAttachment', reviewed_by: 'collector-a', reviewed_at: serverTimestamp(),
    last_updated: serverTimestamp(), history: history(),
  }));
  const proposal = editProposal();
  await assertSucceeds(updateDoc(doc(db('manager-a'), 'cash_expense_requests', 'expense-1'), {
    status: 'editPendingApprovals', previous_status: 'pendingInvoiceAttachment',
    edit_request: editRequest({requiredParties: ['manager', 'general_manager'], proposal}),
    edit_approvals: {manager: approval('manager-a', 'manager')},
    last_updated: serverTimestamp(), history: history(),
  }));
  await assertFails(updateDoc(doc(db('accountant-a'), 'cash_expense_requests', 'expense-1'), {
    edit_approvals: {manager: approval('manager-a', 'manager'), accountant: approval('accountant-a', 'accountant')},
    last_updated: serverTimestamp(), history: history(),
  }));
  await assertSucceeds(updateDoc(doc(db('collector-a'), 'cash_expense_requests', 'expense-1'), {
    status: 'pendingInvoiceAttachment', title: proposal.title, description: proposal.description,
    requested_amount: proposal.requested_amount, approved_amount: proposal.approved_amount,
    currency: proposal.currency, expense_date: proposal.expense_date, manager_notes: proposal.manager_notes,
    edit_approvals: {manager: approval('manager-a', 'manager'), general_manager: approval('collector-a', 'collector')},
    last_updated: serverTimestamp(), history: history(),
  }));
});

test('accountant can request a correction before final approval, while manager and General Manager approve it', async () => {
  await environment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'cash_expense_requests', 'expense-1'), {
      ...expense({status: 'pendingAccountingApproval'}),
      reviewed_by: 'collector-a', invoice_approved_by: 'manager-a',
    });
  });
  const proposal = {...editProposal({amount: 10}), approved_amount: 9};
  await assertSucceeds(updateDoc(doc(db('accountant-a'), 'cash_expense_requests', 'expense-1'), {
    status: 'editPendingApprovals', previous_status: 'pendingAccountingApproval',
    edit_request: editRequest({requiredParties: ['manager', 'general_manager'], party: 'accountant', proposal}),
    edit_approvals: {}, last_updated: serverTimestamp(), history: history(),
  }));
  await assertSucceeds(updateDoc(doc(db('manager-a'), 'cash_expense_requests', 'expense-1'), {
    edit_approvals: {manager: approval('manager-a', 'manager')},
    last_updated: serverTimestamp(), history: history(),
  }));
  await assertSucceeds(updateDoc(doc(db('collector-a'), 'cash_expense_requests', 'expense-1'), {
    status: 'pendingAccountingApproval', title: proposal.title, description: proposal.description,
    requested_amount: proposal.requested_amount, approved_amount: proposal.approved_amount,
    currency: proposal.currency, expense_date: proposal.expense_date, manager_notes: proposal.manager_notes,
    edit_approvals: {manager: approval('manager-a', 'manager'), general_manager: approval('collector-a', 'collector')},
    last_updated: serverTimestamp(), history: history(),
  }));
});

test('a completed expense edit requires all three actual approval parties before changes apply', async () => {
  await environment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'cash_expense_requests', 'expense-1'), expense({status: 'approvedByAccountant'}));
    await updateDoc(doc(context.firestore(), 'cash_expense_requests', 'expense-1'), {
      reviewed_by: 'collector-a', approved_by: 'accountant-a', accounting_reference: 'ACC-1',
    });
  });
  const proposal = editProposal({title: 'Final corrected expense', amount: 18});
  await assertSucceeds(updateDoc(doc(db('manager-a'), 'cash_expense_requests', 'expense-1'), {
    status: 'editPendingApprovals', previous_status: 'approvedByAccountant',
    edit_request: editRequest({requiredParties: ['manager', 'general_manager', 'accountant'], proposal}),
    edit_approvals: {manager: approval('manager-a', 'manager')},
    last_updated: serverTimestamp(), history: history(),
  }));
  await assertSucceeds(updateDoc(doc(db('collector-a'), 'cash_expense_requests', 'expense-1'), {
    edit_approvals: {manager: approval('manager-a', 'manager'), general_manager: approval('collector-a', 'collector')},
    last_updated: serverTimestamp(), history: history(),
  }));
  await assertFails(updateDoc(doc(db('manager-a'), 'cash_expense_requests', 'expense-1'), {
    status: 'approvedByAccountant', title: proposal.title, description: proposal.description,
    requested_amount: proposal.requested_amount, approved_amount: proposal.approved_amount,
    currency: proposal.currency, expense_date: proposal.expense_date, manager_notes: proposal.manager_notes,
    last_updated: serverTimestamp(), history: history(),
  }));
  await assertSucceeds(updateDoc(doc(db('accountant-a'), 'cash_expense_requests', 'expense-1'), {
    status: 'approvedByAccountant', title: proposal.title, description: proposal.description,
    requested_amount: proposal.requested_amount, approved_amount: proposal.approved_amount,
    currency: proposal.currency, expense_date: proposal.expense_date, manager_notes: proposal.manager_notes,
    edit_approvals: {
      manager: approval('manager-a', 'manager'), general_manager: approval('collector-a', 'collector'),
      accountant: approval('accountant-a', 'accountant'),
    },
    last_updated: serverTimestamp(), history: history(),
  }));
});
