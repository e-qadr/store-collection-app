import {after, before, beforeEach, test} from 'node:test';
import {assertFails, assertSucceeds, initializeTestEnvironment} from '@firebase/rules-unit-testing';
import {readFile} from 'node:fs/promises';
import {collection, doc, getDoc, getDocs, query, serverTimestamp, setDoc, updateDoc, where, writeBatch} from 'firebase/firestore';

const projectId = 'demo-store-product-shortages';
let environment;
const unit = {unit_id: 'primary', display_value: 'حبة', raw_value: 'حبة'};

before(async () => {
  const rules = await readFile(new URL('../../firestore.rules', import.meta.url), 'utf8');
  environment = await initializeTestEnvironment({projectId, firestore: {rules}});
});
after(async () => environment.cleanup());
beforeEach(async () => {
  await environment.clearFirestore();
  await environment.withSecurityRulesDisabled(async (context) => {
    const database = context.firestore();
    for (const [uid, role, branchId, name] of [
      ['manager-r', 'manager', 'branch-r', 'Manager R'],
      ['manager-x', 'manager', 'branch-x', 'Manager X'],
      ['collector', 'collector', '', 'Collector'],
      ['accountant', 'accountant', '', 'Accountant'],
      ['inactive', 'manager', 'branch-r', 'Inactive'],
    ]) {
      await setDoc(doc(database, 'users', uid), {role, branchId, name, isActive: uid !== 'inactive'});
    }
    await setDoc(doc(database, 'branches', 'branch-r'), {name: 'R', brand_id: 'brand-r', branch_manager_id: 'manager-r'});
    await setDoc(doc(database, 'branches', 'branch-x'), {name: 'X', brand_id: 'brand-x', branch_manager_id: 'manager-x'});
    await setDoc(doc(database, 'products', 'product-r'), {name: 'Product R', brand_id: 'brand-r', active: true, units: [unit]});
    await setDoc(doc(database, 'products', 'product-x'), {name: 'Product X', brand_id: 'brand-x', active: true, units: [unit]});
    await setDoc(doc(database, 'products', 'archived'), {name: 'Archived', brand_id: 'brand-r', active: false, units: [unit]});
  });
});
const db = (uid) => environment.authenticatedContext(uid).firestore();
function request(id = 'shortage-1') {
  return {
    id, branch_id: 'branch-r', branch_name: 'R', brand_id: 'brand-r',
    product_id: 'product-r', product_name: 'Product R',
    unit_id: 'primary', unit_value: 'حبة', unit_snapshot: unit,
    status: 'pending', created_by: 'manager-r', created_by_name: 'Manager R',
    created_at: serverTimestamp(), last_updated: serverTimestamp(),
  };
}

test('only the assigned branch manager may submit a valid product and unit of their brand', async () => {
  await assertSucceeds(setDoc(doc(db('manager-r'), 'product_shortage_requests', 'shortage-1'), request()));
  await assertFails(setDoc(doc(db('manager-x'), 'product_shortage_requests', 'wrong-branch'), {...request('wrong-branch'), created_by: 'manager-x', created_by_name: 'Manager X'}));
  await assertFails(setDoc(doc(db('inactive'), 'product_shortage_requests', 'inactive'), {...request('inactive'), created_by: 'inactive', created_by_name: 'Inactive'}));
  await assertFails(setDoc(doc(db('manager-r'), 'product_shortage_requests', 'wrong-brand'), {...request('wrong-brand'), product_id: 'product-x', product_name: 'Product X'}));
  await assertFails(setDoc(doc(db('manager-r'), 'product_shortage_requests', 'archived'), {...request('archived'), product_id: 'archived', product_name: 'Archived'}));
  await assertFails(setDoc(doc(db('manager-r'), 'product_shortage_requests', 'wrong-unit'), {...request('wrong-unit'), unit_value: 'صندوق'}));
  await assertFails(setDoc(doc(db('manager-r'), 'product_shortage_requests', 'invented-unit'), {...request('invented-unit'), unit_id: 'box', unit_value: 'صندوق', unit_snapshot: {unit_id: 'box', display_value: 'صندوق'}}));
  await assertFails(setDoc(doc(db('manager-r'), 'product_shortage_requests', 'spoofed'), {...request('spoofed'), product_name: 'Fake'}));
});

test('managers read their own branch, and only the collector can complete an item once', async () => {
  await assertSucceeds(setDoc(doc(db('manager-r'), 'product_shortage_requests', 'shortage-1'), request()));
  await assertSucceeds(getDocs(query(collection(db('manager-r'), 'product_shortage_requests'), where('branch_id', '==', 'branch-r'))));
  await assertFails(getDocs(collection(db('manager-r'), 'product_shortage_requests')));
  await assertFails(getDoc(doc(db('manager-x'), 'product_shortage_requests', 'shortage-1')));
  await assertFails(getDoc(doc(db('accountant'), 'product_shortage_requests', 'shortage-1')));
  await assertSucceeds(getDoc(doc(db('collector'), 'product_shortage_requests', 'shortage-1')));
  const update = {status: 'completed', completed_by: 'collector', completed_by_name: 'Collector', completed_at: serverTimestamp(), last_updated: serverTimestamp()};
  await assertFails(updateDoc(doc(db('manager-r'), 'product_shortage_requests', 'shortage-1'), update));
  await assertFails(updateDoc(doc(db('collector'), 'product_shortage_requests', 'shortage-1'), {...update, product_name: 'Changed'}));
  await assertSucceeds(updateDoc(doc(db('collector'), 'product_shortage_requests', 'shortage-1'), update));
  await assertFails(updateDoc(doc(db('collector'), 'product_shortage_requests', 'shortage-1'), update));
});

test('a manager can submit five different valid catalog items atomically', async () => {
  await environment.withSecurityRulesDisabled(async (context) => {
    const database = context.firestore();
    for (let i = 0; i < 5; i++) {
      await setDoc(doc(database, 'products', `product-${i}`), {
        name: `Product ${i}`, brand_id: 'brand-r', active: true, units: [unit],
      });
    }
  });
  const database = db('manager-r');
  const batch = writeBatch(database);
  for (let i = 0; i < 5; i++) {
    const id = `shortage-${i}`;
    batch.set(doc(database, 'product_shortage_requests', id), {
      ...request(id), product_id: `product-${i}`, product_name: `Product ${i}`,
    });
  }
  await assertSucceeds(batch.commit());
});
