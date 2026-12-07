export type InstallmentSort = 'nearestDue' | 'farthestDue' | 'highestNextInstallment' | 'alphabetical' | 'newestCase' | 'oldestCase';

type UnpaidInstallment = { amount: string; dueAt: string; paidAt: string | null };
type InstallmentCase = { createdAt: string; fullName: string; installments: UnpaidInstallment[] };

function dateKey(value: string) {
  return value.slice(0, 10);
}

function nextUnpaidDue<T extends UnpaidInstallment>(items: T[]) {
  return items.reduce<T | null>((next, item) => {
    if (item.paidAt) return next;
    return !next || dateKey(item.dueAt) < dateKey(next.dueAt) ? item : next;
  }, null);
}

function compareName(left: InstallmentCase, right: InstallmentCase) {
  return left.fullName.localeCompare(right.fullName, 'fa', { sensitivity: 'base' });
}

export function sortInstallmentCases<T extends InstallmentCase>(items: T[], sortBy: InstallmentSort) {
  return [...items].sort((left, right) => {
    const leftDue = nextUnpaidDue(left.installments);
    const rightDue = nextUnpaidDue(right.installments);
    const dueCompare = leftDue && rightDue ? dateKey(leftDue.dueAt).localeCompare(dateKey(rightDue.dueAt)) : 0;

    if (sortBy === 'alphabetical') return compareName(left, right);
    if (sortBy === 'newestCase' || sortBy === 'oldestCase') {
      const dateCompare = Date.parse(left.createdAt) - Date.parse(right.createdAt);
      return (sortBy === 'newestCase' ? -dateCompare : dateCompare) || compareName(left, right);
    }
    if (!leftDue) return rightDue ? 1 : compareName(left, right);
    if (!rightDue) return -1;
    if (sortBy === 'highestNextInstallment') {
      const leftAmount = /^\d+$/.test(leftDue.amount) ? BigInt(leftDue.amount) : 0n;
      const rightAmount = /^\d+$/.test(rightDue.amount) ? BigInt(rightDue.amount) : 0n;
      return (leftAmount === rightAmount ? dueCompare : leftAmount > rightAmount ? -1 : 1) || compareName(left, right);
    }
    return (sortBy === 'nearestDue' ? dueCompare : -dueCompare) || compareName(left, right);
  });
}
