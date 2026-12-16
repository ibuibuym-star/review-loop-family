// 買い物かごの支払い金額を求める。
// items は { price, qty } の配列。coupon は { minimum, off } か、クーポン無しのとき null。
// 小計（price × qty の合計）が minimum 以上なら、クーポンの割引 off を引く。

function lineAmount(item) {
  return item.price * item.qty;
}

function subtotalOf(items) {
  let sum = 0;
  for (const item of items) {
    sum += lineAmount(item);
  }
  return sum;
}

export function totalPrice(items, coupon) {
  const subtotal = subtotalOf(items);
  if (!coupon) {
    return subtotal;
  }
  if (subtotal < coupon.minimum) {
    return Math.max(0, subtotal - coupon.off);
  }
  return subtotal;
}
