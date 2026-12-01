// A product can have more than one barcode. products.barcode is the primary;
// product_barcodes holds the rest. Every screen that searches or scans should
// go through these helpers so a secondary barcode works everywhere the primary
// does.
//
// Loaded as a classic script (like units.js), so it exposes window.Barcodes.
(function (root) {
  'use strict';

  function clean(value) {
    return value == null ? '' : String(value).trim();
  }

  // All barcodes for a product row: the primary column first, then the extras
  // attached by attach(). Duplicates are dropped case-insensitively, because a
  // barcode is compared without regard to case.
  function toList(product) {
    const out = [];
    const seen = new Set();
    const add = (value) => {
      const b = clean(value);
      if (!b) return;
      const key = b.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push(b);
    };
    if (product) {
      add(product.barcode);
      const extras = product.barcodes;
      if (Array.isArray(extras)) extras.forEach(add);
      else if (typeof extras === 'string' && extras) {
        // Tolerate a comma-separated value in case a row was shaped by hand.
        extras.split(',').forEach(add);
      }
    }
    return out;
  }

  function text(product) {
    return toList(product).join(' ').toLowerCase();
  }

  // Exact scan match against any barcode.
  function has(product, query) {
    const q = clean(query).toLowerCase();
    if (!q) return false;
    return toList(product).some((b) => b.toLowerCase() === q);
  }

  // Partial match against any barcode (for type-ahead search).
  function contains(product, query) {
    const q = clean(query).toLowerCase();
    if (!q) return false;
    return toList(product).some((b) => b.toLowerCase().includes(q));
  }

  // Name or any barcode contains the query.
  function search(product, query) {
    const q = clean(query).toLowerCase();
    if (!q) return true;
    if (product && product.name && String(product.name).toLowerCase().includes(q)) return true;
    return contains(product, q);
  }

  // For display in a table cell.
  function display(product, separator) {
    return toList(product).join(separator || '، ');
  }

  // Attach a `barcodes` array to each product row. One query for the whole set,
  // so list screens do not fan out per product.
  async function attach(rows, api) {
    if (!Array.isArray(rows) || !rows.length) return rows;
    const client = api || (typeof window !== 'undefined' ? window.api : null);
    if (!client) return rows;
    let links = [];
    try {
      links = await client.db.all('SELECT product_id, barcode FROM product_barcodes');
    } catch (e) {
      // An older database without the table: the primary barcode still works.
      return rows;
    }
    const byProduct = new Map();
    for (const link of links) {
      if (!byProduct.has(link.product_id)) byProduct.set(link.product_id, []);
      byProduct.get(link.product_id).push(link.barcode);
    }
    for (const row of rows) {
      if (!row) continue;
      const id = row.id != null ? row.id : row.product_id;
      row.barcodes = byProduct.get(id) || [];
    }
    return rows;
  }

  // Barcodes for one product, newest last. Used by the product form.
  async function loadFor(productId, api) {
    const client = api || (typeof window !== 'undefined' ? window.api : null);
    if (!client) return [];
    try {
      const rows = await client.db.all('SELECT barcode FROM product_barcodes WHERE product_id=? ORDER BY id', [productId]);
      return rows.map((r) => r.barcode);
    } catch (e) {
      return [];
    }
  }

  const Barcodes = { toList, text, has, contains, search, display, attach, loadFor };

  if (typeof module !== 'undefined' && module.exports) module.exports = Barcodes;
  root.Barcodes = Barcodes;
})(typeof window !== 'undefined' ? window : globalThis);
