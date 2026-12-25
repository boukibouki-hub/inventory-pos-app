/* ==========================================================================
   نظام مخزون — إدارة المخزون وحركة البضائع (Arabic RTL · Vanilla JS)
   Supabase Auth + RLS + Offline-First Sync Queue + Demo Preview Mode
   جاهز للنقل مباشرة إلى CodePen (script.js)
   ========================================================================== */

(function (globalScope) {
  'use strict';

  /* ---------- إعدادات Supabase (Publishable Key فقط — لا توجد مفاتيح سرية) ---------- */
  const SUPABASE_URL = 'https://puyzumcdsuylfsxieswi.supabase.co';
  const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_XELX-EV25smlkX22HuJOtg_47nLFkxe';

  const STORAGE_KEYS = {
    DEMO_STATE: 'mawasim_demo_state_v1',
    CACHE_STATE: 'mawasim_sb_cache_v1',
    QUEUE: 'mawasim_offline_queue_v1',
    ACTIVE_YEAR: 'mawasim_active_year_v1',
  };

  /* ---------- دوال منطقية نقية (قابلة للاختبار عبر node:test) ---------- */
  function esc(val) {
    if (val === null || val === undefined) return '';
    return String(val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function round2(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) return 0;
    return Math.round((num + Number.EPSILON) * 100) / 100;
  }

  function uuid() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function computeMovementTotals(items, shippingCost, movementType) {
    const ship = Math.max(0, Number(shippingCost) || 0);
    let netTotal = 0;
    let vatTotal = 0;
    let grossTotal = 0;
    let costTotal = 0;
    let unloadingTotal = 0;

    const normalizedItems = (items || []).map(function (it) {
      const qty = Math.max(0, Number(it.quantity) || 0);
      const unitPrice = Math.max(0, Number(it.unit_price) || 0);
      const unitCost = Math.max(0, Number(it.unit_cost) || 0);
      const vatRate = Math.max(0, Math.min(100, Number(it.vat_rate) || 0));
      const net = round2(qty * unitPrice);
      const vat = movementType === 'sale' ? round2(net * (vatRate / 100)) : 0;
      const gross = round2(net + vat);
      const unQty = Math.max(0, Number(it.unloading_qty) || 0);
      const unPrice = Math.max(0, Number(it.unloading_unit_price) || 0);
      const unTotal = round2(unQty * unPrice);

      netTotal += net;
      vatTotal += vat;
      grossTotal += gross;
      costTotal += round2(qty * unitCost);
      unloadingTotal += unTotal;

      return {
        id: it.id || uuid(),
        product_id: it.product_id,
        quantity: qty,
        unit_price: unitPrice,
        unit_cost: unitCost,
        vat_rate: vatRate,
        net_amount: net,
        vat_amount: vat,
        gross_amount: gross,
        batch_number: String(it.batch_number || '').trim(),
        expiry_date: it.expiry_date || '',
        unloading_party: String(it.unloading_party || '').trim(),
        unloading_qty: unQty,
        unloading_unit_price: unPrice,
        unloading_total: unTotal,
      };
    });

    netTotal = round2(netTotal);
    vatTotal = round2(vatTotal);
    grossTotal = round2(grossTotal);
    costTotal = round2(costTotal);
    unloadingTotal = round2(unloadingTotal);
    const marginTotal = movementType === 'sale'
      ? round2(netTotal - costTotal - ship - unloadingTotal)
      : 0;

    return {
      items: normalizedItems,
      net_total: netTotal,
      vat_total: vatTotal,
      gross_total: grossTotal,
      cost_total: costTotal,
      shipping_cost: round2(ship),
      unloading_total: unloadingTotal,
      margin_total: marginTotal,
    };
  }

  /**
   * القاعدة الذهبية للخصوصية:
   * - البيانات غير المؤكدة (draft) لا يراها مدير النظام ولا الزوار مطلقاً.
   * - مدير النظام يرى: confirmed + pending_transfer + مسوداته هو فقط (مثل الجرد الافتتاحي).
   * - مسؤول نقطة البيع يرى: حركات نقطته (بما فيها مسوداته) + التحويلات الموجهة لنقطته.
   * - الزائر يرى: confirmed فقط في النقاط المصرح بها.
   */
  function filterVisibleMovements(movements, user, fiscalYearId) {
    if (!user) return [];
    const list = (movements || []).filter(function (m) {
      return !fiscalYearId || m.fiscal_year_id === fiscalYearId;
    });

    if (user.role === 'admin') {
      return list.filter(function (m) {
        return (
          m.status === 'confirmed' ||
          m.status === 'pending_transfer' ||
          (m.status === 'draft' && m.created_by === user.id)
        );
      });
    }

    if (user.role === 'pos_manager') {
      return list.filter(function (m) {
        if (m.pos_id === user.pos_id) {
          if (m.status === 'draft' && m.movement_type === 'opening' && m.created_by !== user.id) {
            return false;
          }
          return true;
        }
        if (
          m.target_pos_id === user.pos_id &&
          (m.status === 'pending_transfer' || m.status === 'confirmed') &&
          m.movement_type === 'transfer_out'
        ) {
          return true;
        }
        return false;
      });
    }

    const allowed = Array.isArray(user.permitted_pos_ids) ? user.permitted_pos_ids : [];
    return list.filter(function (m) {
      return m.status === 'confirmed' && allowed.indexOf(m.pos_id) !== -1;
    });
  }

  function generateDocNumber(type, existingMovements, yearLabel) {
    const prefixMap = {
      opening: 'OPN',
      external_receipt: 'REC',
      sale: 'INV',
      transfer_out: 'TRF',
      transfer_in: 'TRI',
    };
    const prefix = prefixMap[type] || 'DOC';
    const yr = String(yearLabel || new Date().getFullYear()).slice(0, 4);
    const pattern = new RegExp('^' + prefix + '-' + yr + '-(\\d+)$');
    let maxSeq = 0;
    (existingMovements || []).forEach(function (m) {
      const match = String(m.doc_number || '').match(pattern);
      if (match) {
        const seq = parseInt(match[1], 10);
        if (seq > maxSeq) maxSeq = seq;
      }
    });
    return prefix + '-' + yr + '-' + String(maxSeq + 1).padStart(4, '0');
  }

  function computeStockBalances(movements, products, posList, fiscalYearId, refDateIso) {
    const refTime = refDateIso ? new Date(refDateIso).getTime() : Date.now();
    const dayMs = 86400000;
    const prodMap = {};
    (products || []).forEach(function (p) { prodMap[p.id] = p; });
    const posMap = {};
    (posList || []).forEach(function (p) { posMap[p.id] = p; });

    const buckets = {};
    function ensureBucket(posId, productId) {
      const key = posId + '__' + productId;
      if (!buckets[key]) {
        buckets[key] = {
          pos_id: posId,
          product_id: productId,
          opening_qty: 0,
          in_qty: 0,
          out_qty: 0,
          pending_out_qty: 0,
          pending_in_qty: 0,
          last_out_at: null,
          nearest_expiry: null,
        };
      }
      return buckets[key];
    }

    (movements || []).forEach(function (m) {
      if (fiscalYearId && m.fiscal_year_id !== fiscalYearId) return;
      if (m.status === 'draft') return; // المسودات غير المؤكدة لا تدخل الرصيد

      const items = m.items || [];
      items.forEach(function (it) {
        const qty = Number(it.quantity) || 0;
        if (m.status === 'confirmed') {
          const b = ensureBucket(m.pos_id, it.product_id);
          if (m.movement_type === 'opening') b.opening_qty += qty;
          else if (m.movement_type === 'external_receipt' || m.movement_type === 'transfer_in') b.in_qty += qty;
          else if (m.movement_type === 'sale' || m.movement_type === 'transfer_out') {
            b.out_qty += qty;
            if (!b.last_out_at || new Date(m.movement_at).getTime() > new Date(b.last_out_at).getTime()) {
              b.last_out_at = m.movement_at;
            }
          }
          if (
            (m.movement_type === 'opening' || m.movement_type === 'external_receipt' || m.movement_type === 'transfer_in') &&
            it.expiry_date
          ) {
            if (!b.nearest_expiry || it.expiry_date < b.nearest_expiry) {
              b.nearest_expiry = it.expiry_date;
            }
          }
        } else if (m.status === 'pending_transfer' && m.movement_type === 'transfer_out') {
          const bOut = ensureBucket(m.pos_id, it.product_id);
          bOut.pending_out_qty += qty;
          if (m.target_pos_id) {
            const bIn = ensureBucket(m.target_pos_id, it.product_id);
            bIn.pending_in_qty += qty;
          }
        }
      });
    });

    return Object.keys(buckets).map(function (key) {
      const b = buckets[key];
      const prod = prodMap[b.product_id] || {
        name: 'منتج محذوف', sku: '—', unit: 'قطعة', buy_price: 0, min_stock: 0, max_stock: 999999, stagnant_days: 30, tracks_expiry: false,
      };
      const pos = posMap[b.pos_id] || { name: 'نقطة غير معروفة' };
      const available = round2(b.opening_qty + b.in_qty - b.out_qty - b.pending_out_qty);
      const stockValue = round2(Math.max(0, available) * (Number(prod.buy_price) || 0));

      const lowStock = available <= Number(prod.min_stock || 0);
      const overflow = available >= Number(prod.max_stock || 999999);
      const daysSinceOut = b.last_out_at
        ? Math.floor((refTime - new Date(b.last_out_at).getTime()) / dayMs)
        : 999;
      const stagnant = available > 0 && daysSinceOut >= Number(prod.stagnant_days || 30);

      let expired = false;
      let expiringSoon = false;
      let daysToExpiry = null;
      if (prod.tracks_expiry && b.nearest_expiry && available > 0) {
        daysToExpiry = Math.ceil((new Date(b.nearest_expiry + 'T00:00:00Z').getTime() - refTime) / dayMs);
        if (daysToExpiry < 0) expired = true;
        else if (daysToExpiry <= 30) expiringSoon = true;
      }

      return {
        pos_id: b.pos_id,
        pos_name: pos.name,
        product_id: b.product_id,
        family_id: prod.family_id || '',
        sku: prod.sku,
        product_name: prod.name,
        unit: prod.unit,
        opening_qty: round2(b.opening_qty),
        in_qty: round2(b.in_qty),
        out_qty: round2(b.out_qty),
        pending_out_qty: round2(b.pending_out_qty),
        pending_in_qty: round2(b.pending_in_qty),
        available_qty: available,
        min_stock: Number(prod.min_stock || 0),
        max_stock: Number(prod.max_stock || 999999),
        stock_value: stockValue,
        last_out_at: b.last_out_at,
        days_since_out: daysSinceOut === 999 ? null : daysSinceOut,
        nearest_expiry: b.nearest_expiry,
        days_to_expiry: daysToExpiry,
        low_stock: lowStock,
        overflow: overflow,
        stagnant: stagnant,
        expired: expired,
        expiring_soon: expiringSoon,
      };
    });
  }

  function computeDashboardStats(movements, products, filters) {
    const prodMap = {};
    (products || []).forEach(function (p) { prodMap[p.id] = p; });
    const f = filters || {};

    const matched = (movements || []).filter(function (m) {
      if (m.status === 'draft') return false;
      if (f.posId && f.posId !== 'all' && m.pos_id !== f.posId && m.target_pos_id !== f.posId) return false;
      if (f.customerId && f.customerId !== 'all' && m.customer_id !== f.customerId) return false;
      if (f.dateFrom && String(m.movement_at || '').slice(0, 10) < f.dateFrom) return false;
      if (f.dateTo && String(m.movement_at || '').slice(0, 10) > f.dateTo) return false;
      if (f.type && f.type !== 'all' && m.movement_type !== f.type) return false;
      if (f.productId && f.productId !== 'all') {
        if (!(m.items || []).some(function (it) { return it.product_id === f.productId; })) return false;
      }
      if (f.familyId && f.familyId !== 'all') {
        if (!(m.items || []).some(function (it) {
          const p = prodMap[it.product_id];
          return p && p.family_id === f.familyId;
        })) return false;
      }
      return true;
    });

    const stats = {
      count: matched.length,
      qty_in: 0,
      qty_out: 0,
      net_turnover: 0,
      vat_total: 0,
      gross_turnover: 0,
      cost_total: 0,
      margin_total: 0,
      margin_pct: 0,
      shipping_cost: 0,
      unloading_cost: 0,
      inspections: 0,
      pending_transfers: 0,
      matched: matched,
    };

    matched.forEach(function (m) {
      if (m.status === 'pending_transfer') stats.pending_transfers += 1;
      if (m.trade_inspection) stats.inspections += 1;
      stats.shipping_cost += Number(m.shipping_cost) || 0;
      stats.unloading_cost += Number(m.unloading_total) || 0;

      const items = m.items || [];
      items.forEach(function (it) {
        if (f.productId && f.productId !== 'all' && it.product_id !== f.productId) return;
        if (f.familyId && f.familyId !== 'all') {
          const p = prodMap[it.product_id];
          if (!p || p.family_id !== f.familyId) return;
        }
        const q = Number(it.quantity) || 0;
        if (m.movement_type === 'opening' || m.movement_type === 'external_receipt' || m.movement_type === 'transfer_in') {
          stats.qty_in += q;
        } else if (m.movement_type === 'sale' || m.movement_type === 'transfer_out') {
          stats.qty_out += q;
        }
        if (m.movement_type === 'sale' && m.status === 'confirmed') {
          stats.net_turnover += Number(it.net_amount) || 0;
          stats.vat_total += Number(it.vat_amount) || 0;
          stats.gross_turnover += Number(it.gross_amount) || 0;
          stats.cost_total += round2(q * (Number(it.unit_cost) || 0));
        }
      });
    });

    stats.qty_in = round2(stats.qty_in);
    stats.qty_out = round2(stats.qty_out);
    stats.net_turnover = round2(stats.net_turnover);
    stats.vat_total = round2(stats.vat_total);
    stats.gross_turnover = round2(stats.gross_turnover);
    stats.cost_total = round2(stats.cost_total);
    stats.shipping_cost = round2(stats.shipping_cost);
    stats.unloading_cost = round2(stats.unloading_cost);
    stats.margin_total = round2(stats.net_turnover - stats.cost_total - stats.shipping_cost - stats.unloading_cost);
    stats.margin_pct = stats.net_turnover > 0
      ? round2((stats.margin_total / stats.net_turnover) * 100)
      : 0;

    return stats;
  }

  /* تصدير الدوال النقية عند التشغيل تحت Node لاختبارات الوحدة */
  const PureLogic = {
    esc: esc,
    round2: round2,
    computeMovementTotals: computeMovementTotals,
    filterVisibleMovements: filterVisibleMovements,
    generateDocNumber: generateDocNumber,
    computeStockBalances: computeStockBalances,
    computeDashboardStats: computeDashboardStats,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = PureLogic;
  }

  /* التوقف هنا إذا لم نكن في بيئة متصفح */
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }

  /* ========================================================================
     بيانات البداية لوضع المعاينة المحلي (Demo Mode — معزول تماماً عن Supabase)
     ======================================================================== */
  function createDemoSeed() {
    const today = new Date().toISOString().slice(0, 10);
    const daysAgo = function (d) {
      return new Date(Date.now() - d * 86400000).toISOString();
    };
    const daysFromNow = function (d) {
      return new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
    };

    return {
      fiscal_years: [
        { id: 'fy-2026', year_label: '2026', start_date: '2026-01-01', end_date: '2026-12-31', status: 'open', is_default: true },
        { id: 'fy-2025', year_label: '2025', start_date: '2025-01-01', end_date: '2025-12-31', status: 'closed', is_default: false },
      ],
      pos_locations: [
        { id: 'pos-jeddah', code: 'JED-01', name: 'نقطة بيع جدة الرئيسية', city: 'جدة', address: 'حي الصناعية، طريق الملك فهد', phone: '0501234561', max_capacity: 5000, is_active: true },
        { id: 'pos-riyadh', code: 'RUH-02', name: 'نقطة بيع الرياض', city: 'الرياض', address: 'حي السلي، مستودع رقم 14', phone: '0501234562', max_capacity: 4000, is_active: true },
        { id: 'pos-dammam', code: 'DMM-03', name: 'نقطة بيع الدمام', city: 'الدمام', address: 'المنطقة الصناعية الثانية', phone: '0501234563', max_capacity: 3000, is_active: true },
      ],
      profiles: [
        { id: 'u-admin', full_name: 'طارق العتيبي', email: 'admin@makhzoon.sa', role: 'admin', pos_id: null, permitted_pos_ids: [], can_view_financials: true, is_active: true },
        { id: 'u-jeddah', full_name: 'سلمان الحربي', email: 'jeddah@makhzoon.sa', role: 'pos_manager', pos_id: 'pos-jeddah', permitted_pos_ids: ['pos-jeddah'], can_view_financials: true, is_active: true },
        { id: 'u-riyadh', full_name: 'خالد القحطاني', email: 'riyadh@makhzoon.sa', role: 'pos_manager', pos_id: 'pos-riyadh', permitted_pos_ids: ['pos-riyadh'], can_view_financials: true, is_active: true },
        { id: 'u-visitor', full_name: 'نورة الدوسري (مراقبة)', email: 'visitor@makhzoon.sa', role: 'visitor', pos_id: null, permitted_pos_ids: ['pos-jeddah', 'pos-riyadh'], can_view_financials: true, is_active: true },
      ],
      product_families: [
        { id: 'fam-food', name: 'مواد غذائية أساسية', description: 'أرز، زيوت، سكر، دقيق' },
        { id: 'fam-bev', name: 'مشروبات ومياه', description: 'عصائر ومياه معبأة' },
        { id: 'fam-clean', name: 'منظفات ومستلزمات', description: 'مساحيق ومواد تعقيم' },
      ],
      products: [
        { id: 'pr-rice', sku: 'FD-101', name: 'أرز بسمتي 10 كجم', family_id: 'fam-food', unit: 'كيس', buy_price: 54, sale_price: 72, vat_rate: 15, min_stock: 40, max_stock: 300, stagnant_days: 30, tracks_expiry: true, is_active: true },
        { id: 'pr-oil', sku: 'FD-102', name: 'زيت دوار الشمس 1.5 لتر', family_id: 'fam-food', unit: 'كرتون', buy_price: 78, sale_price: 102, vat_rate: 15, min_stock: 30, max_stock: 200, stagnant_days: 25, tracks_expiry: true, is_active: true },
        { id: 'pr-sugar', sku: 'FD-103', name: 'سكر أبيض ناعم 5 كجم', family_id: 'fam-food', unit: 'كيس', buy_price: 19, sale_price: 26, vat_rate: 15, min_stock: 50, max_stock: 250, stagnant_days: 20, tracks_expiry: true, is_active: true },
        { id: 'pr-water', sku: 'BV-201', name: 'مياه شرب 330 مل (40 عبوة)', family_id: 'fam-bev', unit: 'كرتون', buy_price: 11, sale_price: 16, vat_rate: 15, min_stock: 100, max_stock: 400, stagnant_days: 15, tracks_expiry: true, is_active: true },
        { id: 'pr-juice', sku: 'BV-202', name: 'عصير برتقال طبيعي 1 لتر', family_id: 'fam-bev', unit: 'كرتون', buy_price: 42, sale_price: 58, vat_rate: 15, min_stock: 25, max_stock: 180, stagnant_days: 20, tracks_expiry: true, is_active: true },
        { id: 'pr-det', sku: 'CL-301', name: 'مسحوق غسيل مركز 3 كجم', family_id: 'fam-clean', unit: 'كرتون', buy_price: 88, sale_price: 118, vat_rate: 15, min_stock: 20, max_stock: 140, stagnant_days: 30, tracks_expiry: false, is_active: true },
        { id: 'pr-soap', sku: 'CL-302', name: 'سائل تعقيم 500 مل', family_id: 'fam-clean', unit: 'كرتون', buy_price: 55, sale_price: 76, vat_rate: 15, min_stock: 25, max_stock: 150, stagnant_days: 25, tracks_expiry: true, is_active: true },
      ],
      customers: [
        { id: 'c-1', pos_id: 'pos-jeddah', name: 'أسواق البحر الأحمر المركزية', tax_number: '300112233400003', phone: '0126612233', address: 'جدة - الحمراء', is_active: true },
        { id: 'c-2', pos_id: 'pos-jeddah', name: 'شركة المائدة الحديثة للتجارة', tax_number: '300445566700003', phone: '0126689900', address: 'جدة - الروضة', is_active: true },
        { id: 'c-3', pos_id: 'pos-riyadh', name: 'مؤسسة نجد للتموين الغذائي', tax_number: '310112233900003', phone: '0114422331', address: 'الرياض - الملز', is_active: true },
        { id: 'c-4', pos_id: 'pos-riyadh', name: 'هايبر اليمامة', tax_number: '310998877600003', phone: '0114987654', address: 'الرياض - العليا', is_active: true },
        { id: 'c-5', pos_id: 'pos-dammam', name: 'تموينات الشرقية المتحدة', tax_number: '320554433200003', phone: '0138334455', address: 'الدمام - الشاطئ', is_active: true },
      ],
      movements: [
        {
          id: 'm-open-1', fiscal_year_id: 'fy-2026', doc_number: 'OPN-2026-0001', doc_number_manual: false,
          movement_type: 'opening', status: 'confirmed', pos_id: 'pos-jeddah', target_pos_id: null,
          customer_id: null, customer_name: '', invoice_number: '', driver_name: '', truck_number: '', source_party: 'جرد بداية السنة',
          shipping_cost: 0, unloading_total: 0, net_total: 29460, vat_total: 0, gross_total: 29460, cost_total: 29460, margin_total: 0,
          trade_inspection: false, trade_inspection_notes: '', notes: 'الجرد الافتتاحي المعتمد لنقطة جدة',
          movement_at: '2026-01-02T08:00:00Z', created_by: 'u-admin', confirmed_by: 'u-admin', confirmed_at: '2026-01-02T08:15:00Z',
          items: [
            { id: 'mi-1', product_id: 'pr-rice', quantity: 180, unit_price: 54, unit_cost: 54, vat_rate: 0, net_amount: 9720, vat_amount: 0, gross_amount: 9720, batch_number: 'B26-R1', expiry_date: daysFromNow(180), unloading_party: '', unloading_qty: 0, unloading_unit_price: 0, unloading_total: 0 },
            { id: 'mi-2', product_id: 'pr-oil', quantity: 110, unit_price: 78, unit_cost: 78, vat_rate: 0, net_amount: 8580, vat_amount: 0, gross_amount: 8580, batch_number: 'B26-O1', expiry_date: daysFromNow(14), unloading_party: '', unloading_qty: 0, unloading_unit_price: 0, unloading_total: 0 },
            { id: 'mi-3', product_id: 'pr-water', quantity: 420, unit_price: 11, unit_cost: 11, vat_rate: 0, net_amount: 4620, vat_amount: 0, gross_amount: 4620, batch_number: 'B26-W1', expiry_date: daysFromNow(240), unloading_party: '', unloading_qty: 0, unloading_unit_price: 0, unloading_total: 0 },
            { id: 'mi-4', product_id: 'pr-det', quantity: 60, unit_price: 88, unit_cost: 88, vat_rate: 0, net_amount: 5280, vat_amount: 0, gross_amount: 5280, batch_number: 'B26-D1', expiry_date: '', unloading_party: '', unloading_qty: 0, unloading_unit_price: 0, unloading_total: 0 },
            { id: 'mi-5', product_id: 'pr-juice', quantity: 30, unit_price: 42, unit_cost: 42, vat_rate: 0, net_amount: 1260, vat_amount: 0, gross_amount: 1260, batch_number: 'B26-J1', expiry_date: daysFromNow(-4), unloading_party: '', unloading_qty: 0, unloading_unit_price: 0, unloading_total: 0 },
          ],
        },
        {
          id: 'm-open-2', fiscal_year_id: 'fy-2026', doc_number: 'OPN-2026-0002', doc_number_manual: false,
          movement_type: 'opening', status: 'confirmed', pos_id: 'pos-riyadh', target_pos_id: null,
          customer_id: null, customer_name: '', invoice_number: '', driver_name: '', truck_number: '', source_party: 'جرد بداية السنة',
          shipping_cost: 0, unloading_total: 0, net_total: 8510, vat_total: 0, gross_total: 8510, cost_total: 8510, margin_total: 0,
          trade_inspection: false, trade_inspection_notes: '', notes: 'الجرد الافتتاحي المعتمد لنقطة الرياض',
          movement_at: '2026-01-02T09:00:00Z', created_by: 'u-admin', confirmed_by: 'u-admin', confirmed_at: '2026-01-02T09:10:00Z',
          items: [
            { id: 'mi-6', product_id: 'pr-rice', quantity: 90, unit_price: 54, unit_cost: 54, vat_rate: 0, net_amount: 4860, vat_amount: 0, gross_amount: 4860, batch_number: 'B26-R2', expiry_date: daysFromNow(160), unloading_party: '', unloading_qty: 0, unloading_unit_price: 0, unloading_total: 0 },
            { id: 'mi-7', product_id: 'pr-sugar', quantity: 140, unit_price: 19, unit_cost: 19, vat_rate: 0, net_amount: 2660, vat_amount: 0, gross_amount: 2660, batch_number: 'B26-S1', expiry_date: daysFromNow(280), unloading_party: '', unloading_qty: 0, unloading_unit_price: 0, unloading_total: 0 },
            { id: 'mi-8', product_id: 'pr-soap', quantity: 18, unit_price: 55, unit_cost: 55, vat_rate: 0, net_amount: 990, vat_amount: 0, gross_amount: 990, batch_number: 'B26-SP', expiry_date: daysFromNow(90), unloading_party: '', unloading_qty: 0, unloading_unit_price: 0, unloading_total: 0 },
          ],
        },
        {
          id: 'm-rec-1', fiscal_year_id: 'fy-2026', doc_number: 'REC-2026-0001', doc_number_manual: false,
          movement_type: 'external_receipt', status: 'confirmed', pos_id: 'pos-jeddah', target_pos_id: null,
          customer_id: null, customer_name: '', invoice_number: 'SUP-8841', driver_name: 'ماجد السالم', truck_number: 'أ ب ج 4421', source_party: 'شركة المطاحن الخليجية',
          shipping_cost: 420, unloading_total: 260, net_total: 7600, vat_total: 0, gross_total: 7600, cost_total: 7600, margin_total: 0,
          trade_inspection: true, trade_inspection_notes: 'تم فحص الأوزان وتطابق البطاقة الغذائية بنجاح', notes: 'استلام خارجي مباشر من المورد',
          movement_at: daysAgo(6), created_by: 'u-jeddah', confirmed_by: 'u-jeddah', confirmed_at: daysAgo(6),
          items: [
            { id: 'mi-9', product_id: 'pr-rice', quantity: 100, unit_price: 54, unit_cost: 54, vat_rate: 0, net_amount: 5400, vat_amount: 0, gross_amount: 5400, batch_number: 'EXT-901', expiry_date: daysFromNow(220), unloading_party: 'مؤسسة الرواد للتفريغ', unloading_qty: 100, unloading_unit_price: 2, unloading_total: 200 },
            { id: 'mi-10', product_id: 'pr-water', quantity: 200, unit_price: 11, unit_cost: 11, vat_rate: 0, net_amount: 2200, vat_amount: 0, gross_amount: 2200, batch_number: 'EXT-902', expiry_date: daysFromNow(300), unloading_party: 'مؤسسة الرواد للتفريغ', unloading_qty: 60, unloading_unit_price: 1, unloading_total: 60 },
          ],
        },
        {
          id: 'm-sale-1', fiscal_year_id: 'fy-2026', doc_number: 'INV-2026-0001', doc_number_manual: false,
          movement_type: 'sale', status: 'confirmed', pos_id: 'pos-jeddah', target_pos_id: null,
          customer_id: 'c-1', customer_name: 'أسواق البحر الأحمر المركزية', invoice_number: 'F-2026-309', driver_name: 'ياسر العنزي', truck_number: 'د هـ و 7812', source_party: '',
          shipping_cost: 180, unloading_total: 0, net_total: 9840, vat_total: 1476, gross_total: 11316, cost_total: 7440, margin_total: 2220,
          trade_inspection: false, trade_inspection_notes: '', notes: 'تسليم فوري مع فاتورة ضريبية',
          movement_at: daysAgo(3), created_by: 'u-jeddah', confirmed_by: 'u-jeddah', confirmed_at: daysAgo(3),
          items: [
            { id: 'mi-11', product_id: 'pr-rice', quantity: 80, unit_price: 72, unit_cost: 54, vat_rate: 15, net_amount: 5760, vat_amount: 864, gross_amount: 6624, batch_number: '', expiry_date: '', unloading_party: '', unloading_qty: 0, unloading_unit_price: 0, unloading_total: 0 },
            { id: 'mi-12', product_id: 'pr-oil', quantity: 40, unit_price: 102, unit_cost: 78, vat_rate: 15, net_amount: 4080, vat_amount: 612, gross_amount: 4692, batch_number: '', expiry_date: '', unloading_party: '', unloading_qty: 0, unloading_unit_price: 0, unloading_total: 0 },
          ],
        },
        {
          id: 'm-sale-2', fiscal_year_id: 'fy-2026', doc_number: 'INV-2026-0002', doc_number_manual: false,
          movement_type: 'sale', status: 'confirmed', pos_id: 'pos-riyadh', target_pos_id: null,
          customer_id: 'c-3', customer_name: 'مؤسسة نجد للتموين الغذائي', invoice_number: 'R-2026-114', driver_name: 'فيصل الشمري', truck_number: 'ح ط ي 2093', source_party: '',
          shipping_cost: 120, unloading_total: 0, net_total: 4180, vat_total: 627, gross_total: 4807, cost_total: 3110, margin_total: 950,
          trade_inspection: true, trade_inspection_notes: 'معاينة مفتش التجارة أثناء التسليم — سليم', notes: 'طلبية أسبوعية',
          movement_at: daysAgo(1), created_by: 'u-riyadh', confirmed_by: 'u-riyadh', confirmed_at: daysAgo(1),
          items: [
            { id: 'mi-13', product_id: 'pr-rice', quantity: 40, unit_price: 72, unit_cost: 54, vat_rate: 15, net_amount: 2880, vat_amount: 432, gross_amount: 3312, batch_number: '', expiry_date: '', unloading_party: '', unloading_qty: 0, unloading_unit_price: 0, unloading_total: 0 },
            { id: 'mi-14', product_id: 'pr-sugar', quantity: 50, unit_price: 26, unit_cost: 19, vat_rate: 15, net_amount: 1300, vat_amount: 195, gross_amount: 1495, batch_number: '', expiry_date: '', unloading_party: '', unloading_qty: 0, unloading_unit_price: 0, unloading_total: 0 },
          ],
        },
        {
          id: 'm-trf-pending', fiscal_year_id: 'fy-2026', doc_number: 'TRF-2026-0001', doc_number_manual: false,
          movement_type: 'transfer_out', status: 'pending_transfer', pos_id: 'pos-jeddah', target_pos_id: 'pos-riyadh',
          customer_id: null, customer_name: '', invoice_number: '', driver_name: 'سعيد المالكي', truck_number: 'ك ل م 9901', source_party: '',
          shipping_cost: 350, unloading_total: 0, net_total: 2340, vat_total: 0, gross_total: 2340, cost_total: 2340, margin_total: 0,
          trade_inspection: false, trade_inspection_notes: '', notes: 'تحويل عاجل لدعم مخزون فرع الرياض — بانتظار تأكيد المستلم',
          movement_at: daysAgo(2), created_by: 'u-jeddah', confirmed_by: 'u-jeddah', confirmed_at: daysAgo(2),
          items: [
            { id: 'mi-15', product_id: 'pr-oil', quantity: 30, unit_price: 78, unit_cost: 78, vat_rate: 0, net_amount: 2340, vat_amount: 0, gross_amount: 2340, batch_number: 'B26-O1', expiry_date: daysFromNow(14), unloading_party: '', unloading_qty: 0, unloading_unit_price: 0, unloading_total: 0 },
          ],
        },
        {
          id: 'm-draft-jeddah', fiscal_year_id: 'fy-2026', doc_number: 'REC-2026-0002', doc_number_manual: false,
          movement_type: 'external_receipt', status: 'draft', pos_id: 'pos-jeddah', target_pos_id: null,
          customer_id: null, customer_name: '', invoice_number: 'SUP-9102', driver_name: 'عمر الزهراني', truck_number: 'س ع د 3311', source_party: 'شركة النخبة للتعبئة',
          shipping_cost: 150, unloading_total: 90, net_total: 950, vat_total: 0, gross_total: 950, cost_total: 950, margin_total: 0,
          trade_inspection: false, trade_inspection_notes: '', notes: 'مسودة قيد المراجعة — غير ظاهرة للإدارة أو الزوار',
          movement_at: daysAgo(0), created_by: 'u-jeddah', confirmed_by: null, confirmed_at: null,
          items: [
            { id: 'mi-16', product_id: 'pr-sugar', quantity: 50, unit_price: 19, unit_cost: 19, vat_rate: 0, net_amount: 950, vat_amount: 0, gross_amount: 950, batch_number: 'DR-1', expiry_date: daysFromNow(200), unloading_party: 'عمال النقطة', unloading_qty: 50, unloading_unit_price: 1.8, unloading_total: 90 },
          ],
        },
        {
          id: 'm-2025-sale', fiscal_year_id: 'fy-2025', doc_number: 'INV-2025-0142', doc_number_manual: false,
          movement_type: 'sale', status: 'confirmed', pos_id: 'pos-jeddah', target_pos_id: null,
          customer_id: 'c-2', customer_name: 'شركة المائدة الحديثة للتجارة', invoice_number: 'F-2025-998', driver_name: 'فهد الجهني', truck_number: 'ق ر ش 5102', source_party: '',
          shipping_cost: 140, unloading_total: 0, net_total: 10800, vat_total: 1620, gross_total: 12420, cost_total: 8100, margin_total: 2560,
          trade_inspection: false, trade_inspection_notes: '', notes: 'أرشيف السنة المالية المغلقة 2025',
          movement_at: '2025-11-18T11:30:00Z', created_by: 'u-jeddah', confirmed_by: 'u-jeddah', confirmed_at: '2025-11-18T12:00:00Z',
          items: [
            { id: 'mi-17', product_id: 'pr-rice', quantity: 150, unit_price: 72, unit_cost: 54, vat_rate: 15, net_amount: 10800, vat_amount: 1620, gross_amount: 12420, batch_number: '', expiry_date: '', unloading_party: '', unloading_qty: 0, unloading_unit_price: 0, unloading_total: 0 },
          ],
        },
      ],
      daily_declarations: [
        { id: 'dd-1', fiscal_year_id: 'fy-2026', pos_id: 'pos-jeddah', declaration_date: today, declaration_type: 'presence', notes: 'النقطة مفتوحة وجاهزة للعمليات اليومية', created_by: 'u-jeddah', created_at: daysAgo(0) },
      ],
      announcements: [
        { id: 'an-1', title: 'جرد ربع سنوي إلزامي نهاية الأسبوع', body: 'يرجى من جميع مسؤولي نقاط البيع تأكيد جميع حركات الاستلام والمبيعات قبل الساعة الخامسة مساءً يوم الخميس.', is_pinned: true, created_by: 'u-admin', created_at: daysAgo(2) },
        { id: 'an-2', title: 'تحديث آلية تسجيل تكاليف التفريغ', body: 'يجب إدخال اسم الجهة المنفذة للتفريغ والكمية وسعر الوحدة لكل صنف مستلم من مورد خارجي.', is_pinned: false, created_by: 'u-admin', created_at: daysAgo(5) },
      ],
      messages: [
        { id: 'msg-1', pos_id: 'pos-jeddah', sender_id: 'u-admin', sender_role: 'admin', body: 'مرحباً سلمان، يرجى متابعة التحويل TRF-2026-0001 المرسل إلى فرع الرياض.', is_read: true, created_at: daysAgo(1) },
        { id: 'msg-2', pos_id: 'pos-jeddah', sender_id: 'u-jeddah', sender_role: 'pos_manager', body: 'تم التواصل مع السائق سعيد المالكي وسيتم التسليم اليوم بإذن الله.', is_read: false, created_at: daysAgo(0) },
        { id: 'msg-3', pos_id: 'pos-riyadh', sender_id: 'u-admin', sender_role: 'admin', body: 'خالد، نرجو تأكيد استلام شحنة الزيت فور وصولها لتحديث الأرصدة وإغلاق التنبيه الأحمر.', is_read: false, created_at: daysAgo(0) },
      ],
      notifications: [
        { id: 'n-1', tone: 'red', title: 'تحويل غير مؤكد: TRF-2026-0001', body: 'شحنة 30 كرتون زيت دوار الشمس من جدة إلى الرياض بانتظار تأكيد الاستلام منذ أكثر من 24 ساعة.', pos_id: 'pos-jeddah', target_pos_id: 'pos-riyadh', movement_id: 'm-trf-pending', for_admin: true, is_read: false, created_at: daysAgo(2) },
        { id: 'n-2', tone: 'green', title: 'تم اعتماد استلام خارجي: REC-2026-0001', body: 'تم تأكيد استلام شحنة شركة المطاحن الخليجية في نقطة جدة مع فحص تجارة سليم.', pos_id: 'pos-jeddah', target_pos_id: null, movement_id: 'm-rec-1', for_admin: true, is_read: true, created_at: daysAgo(6) },
      ],
      audit_logs: [
        { id: 'au-1', actor_id: 'u-admin', actor_name: 'طارق العتيبي', actor_role: 'admin', action: 'confirm', entity_type: 'movement', entity_id: 'm-open-1', pos_id: 'pos-jeddah', reason: 'اعتماد الجرد الافتتاحي 2026', payload: { doc_number: 'OPN-2026-0001' }, created_at: '2026-01-02T08:15:00Z' },
        { id: 'au-2', actor_id: 'u-jeddah', actor_name: 'سلمان الحربي', actor_role: 'pos_manager', action: 'confirm', entity_type: 'movement', entity_id: 'm-trf-pending', pos_id: 'pos-jeddah', reason: '', payload: { doc_number: 'TRF-2026-0001', status: 'pending_transfer' }, created_at: daysAgo(2) },
      ],
    };
  }

  /* ========================================================================
     حالة التطبيق
     ======================================================================== */
  const state = {
    sb: null,
    authMode: null, // 'supabase' | 'demo'
    user: null,
    data: null,
    activeYearId: null,
    activeSection: 'dashboard',
    movementsTab: 'all',
    stockTab: 'all',
    messagesTab: 'board',
    activeChatPosId: null,
    masterTab: 'pos',
    simulatedOffline: false,
    queue: loadJson(STORAGE_KEYS.QUEUE, []),
    syncing: false,
    dashFilters: {
      posId: 'all',
      customerId: 'all',
      productId: 'all',
      familyId: 'all',
      type: 'all',
      dateFrom: '',
      dateTo: '',
    },
    reportConfig: {
      groupBy: 'none',
      columns: ['doc_number', 'date', 'type', 'pos', 'party', 'net', 'vat', 'gross', 'costs', 'margin', 'status'],
    },
    editingMovement: null,
  };

  /* ---------- تخزين محلي آمن ---------- */
  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function saveJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (_) {
      // تجاهل أخطاء امتلاء الذاكرة بصمت
    }
  }

  function persistState() {
    if (state.authMode === 'demo' && state.data) {
      saveJson(STORAGE_KEYS.DEMO_STATE, state.data);
    } else if (state.authMode === 'supabase' && state.data) {
      saveJson(STORAGE_KEYS.CACHE_STATE, state.data);
    }
    saveJson(STORAGE_KEYS.QUEUE, state.queue);
    if (state.activeYearId) {
      saveJson(STORAGE_KEYS.ACTIVE_YEAR, state.activeYearId);
    }
  }

  function isOnline() {
    if (state.simulatedOffline) return false;
    return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  }

  /* ---------- تنسيق الأرقام والتواريخ ---------- */
  function fmtMoney(n) {
    const num = Number(n) || 0;
    return num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function fmtQty(n) {
    const num = Number(n) || 0;
    return num.toLocaleString('en-US', { maximumFractionDigits: 3 });
  }

  function fmtDate(iso) {
    if (!iso) return '—';
    return String(iso).slice(0, 10);
  }

  function fmtDateTime(iso) {
    if (!iso) return '—';
    try {
      const d = new Date(iso);
      return d.toISOString().slice(0, 16).replace('T', ' ');
    } catch (_) {
      return String(iso);
    }
  }

  function typeLabel(t) {
    return ({
      opening: 'جرد افتتاحي',
      external_receipt: 'استلام خارجي',
      sale: 'مبيعات / صادر',
      transfer_out: 'تحويل صادر',
      transfer_in: 'تحويل وارد',
    })[t] || t;
  }

  function statusLabel(s) {
    return ({
      draft: 'غير مؤكد (مسودة)',
      pending_transfer: 'تحويل قيد الانتظار',
      confirmed: 'مؤكد',
    })[s] || s;
  }

  function statusClass(s) {
    if (s === 'confirmed') return 'status-confirmed';
    if (s === 'pending_transfer') return 'status-pending';
    return 'status-draft';
  }

  function roleLabel(r) {
    return ({
      admin: 'مدير النظام',
      pos_manager: 'مسؤول نقطة بيع',
      visitor: 'زائر (قراءة فقط)',
    })[r] || r;
  }

  function actionLabel(a) {
    return ({
      create: 'إنشاء',
      update: 'تعديل',
      delete: 'حذف',
      confirm: 'تأكيد',
      confirm_transfer_receipt: 'تأكيد استلام تحويل',
      unconfirm: 'إلغاء تأكيد',
      backup_export: 'تصدير نسخة احتياطية',
      backup_restore: 'استعادة نسخة احتياطية',
      daily_declaration: 'تصريح يومي',
    })[a] || a;
  }

  function getPosName(id) {
    const p = (state.data.pos_locations || []).find(function (x) { return x.id === id; });
    return p ? p.name : '—';
  }

  function getProduct(id) {
    return (state.data.products || []).find(function (x) { return x.id === id; }) || null;
  }

  function getFamilyName(id) {
    const f = (state.data.product_families || []).find(function (x) { return x.id === id; });
    return f ? f.name : 'غير مصنف';
  }

  function getActiveYear() {
    return (state.data.fiscal_years || []).find(function (y) { return y.id === state.activeYearId; }) ||
      (state.data.fiscal_years || [])[0] || null;
  }

  function isYearClosed() {
    const fy = getActiveYear();
    return Boolean(fy && fy.status === 'closed');
  }

  /* ---------- الإشعارات المنبثقة (Toast) ---------- */
  function toast(message, kind) {
    const host = document.getElementById('toast-container');
    if (!host) return;
    const el = document.createElement('div');
    el.className = 'toast ' + (kind || '');
    el.setAttribute('role', 'status');
    el.textContent = message;
    host.appendChild(el);
    setTimeout(function () {
      el.style.opacity = '0';
      el.style.transform = 'translateY(8px)';
      setTimeout(function () { el.remove(); }, 220);
    }, 3800);
  }

  /* ---------- سجل التدقيق ---------- */
  function addAudit(action, entityType, entityId, posId, reason, payload) {
    const entry = {
      id: uuid(),
      actor_id: state.user ? state.user.id : null,
      actor_name: state.user ? state.user.full_name : 'نظام',
      actor_role: state.user ? state.user.role : '',
      action: action,
      entity_type: entityType,
      entity_id: String(entityId || ''),
      pos_id: posId || null,
      reason: reason || '',
      payload: payload || {},
      created_at: new Date().toISOString(),
    };
    state.data.audit_logs.unshift(entry);
    if (state.authMode === 'supabase' && isOnline()) {
      state.sb.from('audit_logs').insert({
        actor_id: entry.actor_id,
        actor_name: entry.actor_name,
        actor_role: entry.actor_role,
        action: entry.action,
        entity_type: entry.entity_type,
        entity_id: entry.entity_id,
        pos_id: entry.pos_id,
        reason: entry.reason,
        payload: entry.payload,
      }).then(function () {}, function () {});
    }
  }

  /* ---------- طابور المزامنة دون اتصال (Offline-First Queue) ---------- */
  function enqueueOp(op) {
    const entry = Object.assign({
      client_op_id: uuid(),
      created_at: new Date().toISOString(),
      synced: false,
    }, op);
    state.queue.push(entry);
    persistState();
    updateSyncIndicator();
    return entry;
  }

  async function processSyncQueue(manual) {
    if (state.syncing) return;
    if (!isOnline()) {
      if (manual) toast('لا يوجد اتصال حالياً. العمليات محفوظة محلياً وسيتم إرسالها عند عودة الشبكة.', 'warning');
      updateSyncIndicator();
      return;
    }
    if (state.queue.length === 0) {
      if (manual) toast('جميع العمليات متزامنة بالفعل.', 'success');
      updateSyncIndicator();
      return;
    }

    state.syncing = true;
    updateSyncIndicator();
    let syncedCount = 0;
    const remaining = [];

    for (let i = 0; i < state.queue.length; i++) {
      const op = state.queue[i];
      try {
        if (state.authMode === 'supabase' && state.sb) {
          await executeRemoteOp(op);
        }
        syncedCount += 1;
      } catch (err) {
        if (manual) {
          toast('تعذرت مزامنة عملية: ' + (err.message || 'خطأ شبكة'), 'error');
        }
        remaining.push(op);
      }
    }

    state.queue = remaining;
    state.syncing = false;
    persistState();
    updateSyncIndicator();

    if (syncedCount > 0) {
      toast('تمت المزامنة بنجاح: ' + syncedCount + ' عملية.', 'success');
      if (state.authMode === 'supabase') {
        await fetchSupabaseData();
      }
      render();
    }
  }

  async function executeRemoteOp(op) {
    const sb = state.sb;
    if (op.kind === 'upsert_movement') {
      const m = op.data;
      const movPayload = {
        id: m.id,
        client_op_id: op.client_op_id,
        fiscal_year_id: m.fiscal_year_id,
        doc_number: m.doc_number,
        doc_number_manual: Boolean(m.doc_number_manual),
        movement_type: m.movement_type,
        status: m.status,
        pos_id: m.pos_id,
        target_pos_id: m.target_pos_id || null,
        customer_id: m.customer_id || null,
        customer_name: m.customer_name || '',
        invoice_number: m.invoice_number || '',
        driver_name: m.driver_name || '',
        truck_number: m.truck_number || '',
        source_party: m.source_party || '',
        shipping_cost: m.shipping_cost || 0,
        unloading_total: m.unloading_total || 0,
        net_total: m.net_total || 0,
        vat_total: m.vat_total || 0,
        gross_total: m.gross_total || 0,
        cost_total: m.cost_total || 0,
        margin_total: m.margin_total || 0,
        trade_inspection: Boolean(m.trade_inspection),
        trade_inspection_notes: m.trade_inspection_notes || '',
        notes: m.notes || '',
        movement_at: m.movement_at,
        created_by: m.created_by,
      };
      const res1 = await sb.from('movements').upsert(movPayload, { onConflict: 'id' });
      if (res1.error) throw res1.error;

      await sb.from('movement_items').delete().eq('movement_id', m.id);
      if (m.items && m.items.length > 0) {
        const itemsPayload = m.items.map(function (it) {
          return {
            movement_id: m.id,
            product_id: it.product_id,
            quantity: it.quantity,
            unit_price: it.unit_price,
            unit_cost: it.unit_cost,
            vat_rate: it.vat_rate,
            net_amount: it.net_amount,
            vat_amount: it.vat_amount,
            gross_amount: it.gross_amount,
            batch_number: it.batch_number || '',
            expiry_date: it.expiry_date || null,
            unloading_party: it.unloading_party || '',
            unloading_qty: it.unloading_qty || 0,
            unloading_unit_price: it.unloading_unit_price || 0,
            unloading_total: it.unloading_total || 0,
          };
        });
        const res2 = await sb.from('movement_items').insert(itemsPayload);
        if (res2.error) throw res2.error;
      }
    } else if (op.kind === 'confirm_movement') {
      const res = await sb.rpc('confirm_movement', { p_movement_id: op.movement_id });
      if (res.error) throw res.error;
    } else if (op.kind === 'confirm_transfer_receipt') {
      const res = await sb.rpc('confirm_transfer_receipt', { p_transfer_out_id: op.movement_id });
      if (res.error) throw res.error;
    } else if (op.kind === 'unconfirm_movement') {
      const res = await sb.rpc('unconfirm_movement', { p_movement_id: op.movement_id, p_reason: op.reason || '' });
      if (res.error) throw res.error;
    } else if (op.kind === 'delete_movement') {
      const res = await sb.from('movements').delete().eq('id', op.movement_id);
      if (res.error) throw res.error;
    } else if (op.kind === 'daily_declaration') {
      const res = await sb.from('daily_declarations').insert(Object.assign({}, op.data, { client_op_id: op.client_op_id }));
      if (res.error) throw res.error;
    } else if (op.kind === 'send_message') {
      const res = await sb.from('messages').insert(Object.assign({}, op.data, { client_op_id: op.client_op_id }));
      if (res.error) throw res.error;
    } else if (op.kind === 'upsert_master') {
      const res = await sb.from(op.table).upsert(op.data);
      if (res.error) throw res.error;
    } else if (op.kind === 'delete_master') {
      const res = await sb.from(op.table).delete().eq('id', op.id);
      if (res.error) throw res.error;
    }
  }

  function commitOp(op) {
    if (state.authMode === 'supabase') {
      if (isOnline()) {
        executeRemoteOp(op)
          .then(function () {
            persistState();
            updateSyncIndicator();
          })
          .catch(function (err) {
            enqueueOp(op);
            toast('حُفظت العملية محلياً لعدم استقرار الاتصال: ' + (err.message || ''), 'warning');
          });
      } else {
        enqueueOp(op);
        toast('أنت غير متصل: تم حفظ العملية محلياً وستتم مزامنتها تلقائياً عند عودة الاتصال.', 'warning');
      }
    } else {
      // في وضع المعاينة المحلي: إذا كان وضع عدم الاتصال المحاكى مفعلاً نضع العملية في الطابور لإظهار تجربة المزامنة الكاملة
      if (state.simulatedOffline) {
        enqueueOp(op);
        toast('وضع عدم الاتصال (محاكاة): أضيفت العملية لطابور المزامنة المحلي.', 'warning');
      } else {
        persistState();
      }
    }
  }

  function updateSyncIndicator() {
    const btn = document.getElementById('sync-status-btn');
    const txt = document.getElementById('sync-status-text');
    const cnt = document.getElementById('sync-pending-count');
    if (!btn || !txt || !cnt) return;

    btn.classList.remove('offline', 'pending');
    if (state.syncing) {
      btn.classList.add('pending');
      txt.textContent = 'جارٍ المزامنة...';
    } else if (!isOnline()) {
      btn.classList.add('offline');
      txt.textContent = 'غير متصل';
    } else if (state.queue.length > 0) {
      btn.classList.add('pending');
      txt.textContent = 'بانتظار المزامنة';
    } else {
      txt.textContent = 'متصل';
    }

    if (state.queue.length > 0) {
      cnt.textContent = String(state.queue.length);
      cnt.hidden = false;
    } else {
      cnt.hidden = true;
    }
  }

  /* ---------- Supabase Auth وجلب البيانات ---------- */
  function initSupabaseClient() {
    if (globalScope.supabase && typeof globalScope.supabase.createClient === 'function') {
      state.sb = globalScope.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: false,
        },
      });
    }
  }

  async function fetchSupabaseData() {
    const sb = state.sb;
    if (!sb) throw new Error('مكتبة Supabase غير محملة');

    const [
      fyRes, posRes, famRes, prodRes, custRes, movRes, itemsRes,
      ddRes, annRes, msgRes, notifRes, profRes, auditRes,
    ] = await Promise.all([
      sb.from('fiscal_years').select('*').order('year_label', { ascending: false }),
      sb.from('pos_locations').select('*').order('name'),
      sb.from('product_families').select('*').order('name'),
      sb.from('products').select('*').order('name'),
      sb.from('customers').select('*').order('name'),
      sb.from('movements').select('*').order('movement_at', { ascending: false }),
      sb.from('movement_items').select('*'),
      sb.from('daily_declarations').select('*').order('declaration_date', { ascending: false }),
      sb.from('announcements').select('*').order('is_pinned', { ascending: false }).order('created_at', { ascending: false }),
      sb.from('messages').select('*').order('created_at', { ascending: true }),
      sb.from('notifications').select('*').order('created_at', { ascending: false }),
      state.user.role === 'admin'
        ? sb.from('profiles').select('*').order('full_name')
        : Promise.resolve({ data: [state.user], error: null }),
      state.user.role === 'admin'
        ? sb.from('audit_logs').select('*').order('created_at', { ascending: false }).limit(200)
        : Promise.resolve({ data: [], error: null }),
    ]);

    if (fyRes.error) throw fyRes.error;

    const itemsByMov = {};
    (itemsRes.data || []).forEach(function (it) {
      if (!itemsByMov[it.movement_id]) itemsByMov[it.movement_id] = [];
      itemsByMov[it.movement_id].push(it);
    });

    const movements = (movRes.data || []).map(function (m) {
      return Object.assign({}, m, { items: itemsByMov[m.id] || [] });
    });

    state.data = {
      fiscal_years: fyRes.data || [],
      pos_locations: posRes.data || [],
      product_families: famRes.data || [],
      products: prodRes.data || [],
      customers: custRes.data || [],
      movements: movements,
      daily_declarations: ddRes.data || [],
      announcements: annRes.data || [],
      messages: msgRes.data || [],
      notifications: notifRes.data || [],
      profiles: profRes.data || [state.user],
      audit_logs: auditRes.data || [],
    };

    const savedYear = loadJson(STORAGE_KEYS.ACTIVE_YEAR, null);
    const foundYear = state.data.fiscal_years.find(function (y) { return y.id === savedYear; });
    state.activeYearId = foundYear
      ? foundYear.id
      : (state.data.fiscal_years.find(function (y) { return y.is_default; }) || state.data.fiscal_years[0] || {}).id || null;

    saveJson(STORAGE_KEYS.CACHE_STATE, state.data);
  }

  async function handleSupabaseLogin(email, password) {
    const errBox = document.getElementById('auth-error');
    const submitBtn = document.getElementById('login-submit-btn');
    errBox.hidden = true;
    errBox.textContent = '';

    if (!email || !password) {
      errBox.textContent = 'يرجى إدخال البريد الإلكتروني وكلمة المرور.';
      errBox.hidden = false;
      return;
    }

    if (!state.sb) {
      errBox.textContent = 'تعذر تحميل مكتبة Supabase من الشبكة. يمكنك استخدام وضع المعاينة المحلي.';
      errBox.hidden = false;
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'جارٍ التحقق...';

    try {
      const authRes = await state.sb.auth.signInWithPassword({ email: email.trim(), password: password });
      if (authRes.error) throw authRes.error;

      const userId = authRes.data.user.id;
      const profRes = await state.sb.from('profiles').select('*').eq('id', userId).single();
      if (profRes.error) {
        throw new Error('تم تسجيل الدخول لكن جدول profiles غير مهيأ بعد. يرجى تشغيل ملف supabase_schema.sql في Supabase SQL Editor.');
      }

      state.authMode = 'supabase';
      state.user = profRes.data;
      await fetchSupabaseData();
      enterApp();
      processSyncQueue(false);
    } catch (err) {
      errBox.textContent = err.message || 'فشل تسجيل الدخول. تحقق من البيانات أو من إعداد الجداول.';
      errBox.hidden = false;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'دخول عبر Supabase';
    }
  }

  function enterDemoMode(roleKey) {
    const existing = loadJson(STORAGE_KEYS.DEMO_STATE, null);
    state.data = existing && existing.fiscal_years ? existing : createDemoSeed();
    saveJson(STORAGE_KEYS.DEMO_STATE, state.data);
    state.authMode = 'demo';

    const roleUserMap = {
      admin: 'u-admin',
      pos_jeddah: 'u-jeddah',
      pos_riyadh: 'u-riyadh',
      visitor: 'u-visitor',
    };
    const uid = roleUserMap[roleKey] || 'u-admin';
    state.user = state.data.profiles.find(function (p) { return p.id === uid; }) || state.data.profiles[0];

    const savedYear = loadJson(STORAGE_KEYS.ACTIVE_YEAR, null);
    const hasYear = state.data.fiscal_years.find(function (y) { return y.id === savedYear; });
    state.activeYearId = hasYear ? hasYear.id : state.data.fiscal_years[0].id;

    state.dashFilters = {
      posId: state.user.role === 'pos_manager' ? state.user.pos_id : 'all',
      customerId: 'all',
      productId: 'all',
      familyId: 'all',
      type: 'all',
      dateFrom: '',
      dateTo: '',
    };
    state.activeChatPosId = state.user.role === 'pos_manager'
      ? state.user.pos_id
      : (state.data.pos_locations[0] ? state.data.pos_locations[0].id : null);

    enterApp();
  }

  function enterApp() {
    document.getElementById('auth-view').hidden = true;
    document.getElementById('app-shell').hidden = false;
    state.activeSection = 'dashboard';
    render();
  }

  async function logout() {
    if (state.authMode === 'supabase' && state.sb) {
      try { await state.sb.auth.signOut(); } catch (_) {}
    }
    state.authMode = null;
    state.user = null;
    document.getElementById('app-shell').hidden = true;
    document.getElementById('auth-view').hidden = false;
    closeSidebarMobile();
  }

  /* ---------- التنقل والقائمة الجانبية ---------- */
  function getNavGroups() {
    const role = state.user.role;
    const redNotifs = getVisibleNotifications().filter(function (n) { return n.tone === 'red' && !n.is_read; }).length;
    const unreadMsgs = getVisibleMessages().filter(function (m) {
      return !m.is_read && m.sender_id !== state.user.id;
    }).length;
    const alertsCount = getStockAlertsSummary().total;

    const groups = [
      {
        label: 'العمليات الرئيسية',
        items: [
          { id: 'dashboard', label: 'لوحة التحكم' },
          { id: 'movements', label: 'حركة البضائع' },
          { id: 'stock', label: 'المخزون والتنبيهات', badge: alertsCount || 0, badgeTone: 'neutral' },
          { id: 'daily', label: 'الحضور اليومي' },
        ],
      },
      {
        label: 'التقارير والتواصل',
        items: [
          { id: 'notifications', label: 'الإشعارات', badge: redNotifs || 0, badgeTone: 'red' },
          { id: 'reports', label: 'منشئ التقارير و PDF' },
          { id: 'messages', label: 'الرسائل واللوحة العامة', badge: unreadMsgs || 0, badgeTone: 'green' },
        ],
      },
    ];

    if (role === 'admin') {
      groups.push({
        label: 'الإدارة والحوكمة',
        items: [
          { id: 'master', label: 'البيانات الأساسية' },
          { id: 'audit', label: 'التدقيق والنسخ الاحتياطي' },
        ],
      });
    }

    return groups;
  }

  function getVisibleNotifications() {
    const list = state.data.notifications || [];
    if (state.user.role === 'admin') {
      return list.filter(function (n) { return n.for_admin; });
    }
    if (state.user.role === 'pos_manager') {
      return list.filter(function (n) {
        return n.pos_id === state.user.pos_id || n.target_pos_id === state.user.pos_id;
      });
    }
    return [];
  }

  function getVisibleMessages() {
    const list = state.data.messages || [];
    if (state.user.role === 'admin') return list;
    if (state.user.role === 'pos_manager') {
      return list.filter(function (m) { return m.pos_id === state.user.pos_id; });
    }
    return [];
  }

  function getStockBalancesForUser() {
    const all = computeStockBalances(
      state.data.movements,
      state.data.products,
      state.data.pos_locations,
      state.activeYearId
    );
    if (state.user.role === 'admin') return all;
    if (state.user.role === 'pos_manager') {
      return all.filter(function (b) { return b.pos_id === state.user.pos_id; });
    }
    const allowed = state.user.permitted_pos_ids || [];
    return all.filter(function (b) { return allowed.indexOf(b.pos_id) !== -1; });
  }

  function getStockAlertsSummary() {
    const rows = getStockBalancesForUser();
    const low = rows.filter(function (r) { return r.low_stock; }).length;
    const overflow = rows.filter(function (r) { return r.overflow; }).length;
    const stagnant = rows.filter(function (r) { return r.stagnant; }).length;
    const expiry = rows.filter(function (r) { return r.expired || r.expiring_soon; }).length;
    return { low: low, overflow: overflow, stagnant: stagnant, expiry: expiry, total: low + overflow + stagnant + expiry };
  }

  function renderSidebarAndTopbar() {
    const nav = document.getElementById('sidebar-nav');
    const groups = getNavGroups();
    nav.innerHTML = groups.map(function (g) {
      return (
        '<div class="nav-group">' +
        '<div class="nav-group-label">' + esc(g.label) + '</div>' +
        g.items.map(function (it) {
          const active = state.activeSection === it.id ? ' active' : '';
          const badge = it.badge
            ? '<span class="nav-count ' + (it.badgeTone || '') + '">' + esc(it.badge) + '</span>'
            : '';
          return (
            '<button type="button" class="nav-item' + active + '" data-nav="' + esc(it.id) + '">' +
            '<span class="nav-item-text">' + esc(it.label) + '</span>' +
            badge +
            '</button>'
          );
        }).join('') +
        '</div>'
      );
    }).join('');

    nav.querySelectorAll('[data-nav]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.activeSection = btn.getAttribute('data-nav');
        closeSidebarMobile();
        render();
      });
    });

    document.getElementById('user-avatar').textContent = (state.user.full_name || 'م').trim().charAt(0);
    document.getElementById('user-name').textContent = state.user.full_name;
    const posSuffix = state.user.role === 'pos_manager' && state.user.pos_id
      ? ' · ' + getPosName(state.user.pos_id)
      : '';
    document.getElementById('user-role-label').textContent = roleLabel(state.user.role) + posSuffix;
    document.getElementById('mode-indicator-text').textContent =
      state.authMode === 'demo' ? 'وضع معاينة محلي (بيانات تجريبية)' : 'متصل بقاعدة بيانات Supabase';

    const titleMap = {
      dashboard: 'لوحة التحكم والمؤشرات',
      movements: 'حركة البضائع',
      stock: 'المخزون والتنبيهات',
      daily: 'الحضور اليومي',
      notifications: 'الإشعارات',
      reports: 'منشئ التقارير و PDF',
      messages: 'الرسائل واللوحة العامة',
      master: 'البيانات الأساسية',
      audit: 'التدقيق والنسخ الاحتياطي',
    };
    document.getElementById('page-title').textContent = titleMap[state.activeSection] || 'مخزون';

    const fySelect = document.getElementById('fiscal-year-select');
    fySelect.innerHTML = (state.data.fiscal_years || []).map(function (fy) {
      const sel = fy.id === state.activeYearId ? ' selected' : '';
      const suffix = fy.status === 'closed' ? ' (مغلقة)' : '';
      return '<option value="' + esc(fy.id) + '"' + sel + '>' + esc(fy.year_label + suffix) + '</option>';
    }).join('');

    const primaryBtn = document.getElementById('primary-action-btn');
    const canCreateMov = !isYearClosed() && (state.user.role === 'admin' || state.user.role === 'pos_manager');
    if (canCreateMov && (state.activeSection === 'dashboard' || state.activeSection === 'movements')) {
      primaryBtn.hidden = false;
      primaryBtn.textContent = state.user.role === 'admin' ? 'إضافة حركة / جرد' : 'تسجيل حركة جديدة';
    } else {
      primaryBtn.hidden = true;
    }

    updateSyncIndicator();
  }

  /* ---------- رسم الرسم البياني الخطي/العمودي عبر SVG نقي (بدون مكتبات) ---------- */
  function buildPosBarChartSvg(movements) {
    const posList = state.data.pos_locations || [];
    const rows = posList.map(function (pos) {
      const s = computeDashboardStats(movements, state.data.products, { posId: pos.id });
      return {
        label: pos.name.replace('نقطة بيع ', ''),
        sales: s.net_turnover,
        margin: Math.max(0, s.margin_total),
        costs: round2(s.shipping_cost + s.unloading_cost),
      };
    });

    const maxVal = Math.max(100, ...rows.map(function (r) { return Math.max(r.sales, r.margin, r.costs); }));
    const width = 580;
    const height = 220;
    const padL = 56;
    const padR = 20;
    const padT = 22;
    const padB = 46;
    const chartW = width - padL - padR;
    const chartH = height - padT - padB;
    const groupW = rows.length > 0 ? chartW / rows.length : chartW;

    let bars = '';
    let grid = '';
    for (let i = 0; i <= 4; i++) {
      const y = padT + (chartH * i) / 4;
      const val = Math.round(maxVal * (1 - i / 4));
      grid += '<line x1="' + padL + '" y1="' + y + '" x2="' + (width - padR) + '" y2="' + y + '" stroke="#e2e8f0" stroke-width="1"/>';
      grid += '<text x="' + (padL - 8) + '" y="' + (y + 4) + '" text-anchor="end" font-size="10" fill="#64748b" font-family="IBM Plex Mono, monospace">' + val.toLocaleString('en-US') + '</text>';
    }

    rows.forEach(function (r, idx) {
      const cx = padL + idx * groupW + groupW / 2;
      const bW = Math.min(24, groupW / 5);
      const hSales = (r.sales / maxVal) * chartH;
      const hMargin = (r.margin / maxVal) * chartH;
      const hCosts = (r.costs / maxVal) * chartH;

      bars +=
        '<rect x="' + (cx - bW * 1.6) + '" y="' + (padT + chartH - hSales) + '" width="' + bW + '" height="' + hSales + '" rx="3" fill="#0f766e"><title>المبيعات الصافية: ' + fmtMoney(r.sales) + '</title></rect>' +
        '<rect x="' + (cx - bW * 0.5) + '" y="' + (padT + chartH - hMargin) + '" width="' + bW + '" height="' + hMargin + '" rx="3" fill="#15803d"><title>الهامش: ' + fmtMoney(r.margin) + '</title></rect>' +
        '<rect x="' + (cx + bW * 0.6) + '" y="' + (padT + chartH - hCosts) + '" width="' + bW + '" height="' + hCosts + '" rx="3" fill="#b45309"><title>الشحن والتفريغ: ' + fmtMoney(r.costs) + '</title></rect>' +
        '<text x="' + cx + '" y="' + (height - 20) + '" text-anchor="middle" font-size="12" font-weight="600" fill="#334155" font-family="Cairo, sans-serif">' + esc(r.label) + '</text>';
    });

    const legend =
      '<div style="display:flex;gap:16px;font-size:12px;color:#475569;margin-top:8px;justify-content:center;flex-wrap:wrap">' +
      '<span><strong style="color:#0f766e">■</strong> صافي المبيعات</span>' +
      '<span><strong style="color:#15803d">■</strong> صافي الهامش</span>' +
      '<span><strong style="color:#b45309">■</strong> الشحن والتفريغ</span>' +
      '</div>';

    return '<div class="chart-box"><svg viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="مقارنة المبيعات والهوامش والتكاليف حسب نقاط البيع">' + grid + bars + '</svg>' + legend + '</div>';
  }

  /* ========================================================================
     1. لوحة التحكم والمؤشرات (Dashboard)
     ======================================================================== */
  function renderDashboard(host) {
    const visible = filterVisibleMovements(state.data.movements, state.user, state.activeYearId);
    const stats = computeDashboardStats(visible, state.data.products, state.dashFilters);
    const fy = getActiveYear();
    const pendingTransfers = visible.filter(function (m) { return m.status === 'pending_transfer'; });
    const draftsCount = state.user.role === 'pos_manager'
      ? visible.filter(function (m) { return m.status === 'draft' && m.pos_id === state.user.pos_id; }).length
      : 0;
    const stockAlerts = getStockAlertsSummary();
    const today = new Date().toISOString().slice(0, 10);
    const missingDaily = state.user.role === 'admin'
      ? (state.data.pos_locations || []).filter(function (pos) {
        return !(state.data.daily_declarations || []).some(function (d) {
          return d.fiscal_year_id === state.activeYearId && d.pos_id === pos.id && d.declaration_date === today;
        });
      })
      : [];

    const posOptions = state.user.role === 'pos_manager'
      ? state.data.pos_locations.filter(function (p) { return p.id === state.user.pos_id; })
      : state.user.role === 'visitor'
        ? state.data.pos_locations.filter(function (p) { return (state.user.permitted_pos_ids || []).indexOf(p.id) !== -1; })
        : state.data.pos_locations;

    let banners = '';
    if (fy && fy.status === 'closed') {
      banners += '<div class="inline-alert alert-warning">أنت تتصفح ملف السنة المالية المغلقة <strong>' + esc(fy.year_label) + '</strong>. هذا الملف مستقل وللقراءة فقط.</div>';
    }
    if (pendingTransfers.length > 0) {
      banners +=
        '<div class="inline-alert alert-danger" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">' +
        '<span>يوجد <strong>' + pendingTransfers.length + '</strong> تحويل بضائع بانتظار تأكيد الاستلام (تنبيه أحمر).</span>' +
        '<button type="button" class="link-btn danger" data-goto-section="notifications">مراجعة الإشعارات</button>' +
        '</div>';
    }
    if (draftsCount > 0) {
      banners +=
        '<div class="inline-alert alert-warning" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">' +
        '<span>لديك <strong>' + draftsCount + '</strong> حركة غير مؤكدة (مسودة مخفية عن الإدارة والزوار).</span>' +
        '<button type="button" class="link-btn amber" data-goto-section="movements">مراجعة وتأكيد</button>' +
        '</div>';
    }

    const recentRows = stats.matched.slice(0, 7).map(function (m) {
      const party = m.movement_type === 'sale'
        ? m.customer_name
        : m.movement_type === 'transfer_out'
          ? 'إلى ' + getPosName(m.target_pos_id)
          : m.source_party || '—';
      return (
        '<tr>' +
        '<td class="mono">' + esc(m.doc_number) + '</td>' +
        '<td>' + esc(typeLabel(m.movement_type)) + '</td>' +
        '<td>' + esc(getPosName(m.pos_id)) + '</td>' +
        '<td>' + esc(party) + '</td>' +
        '<td class="num">' + fmtMoney(m.gross_total) + '</td>' +
        '<td><span class="status-text ' + statusClass(m.status) + '">' + esc(statusLabel(m.status)) + '</span></td>' +
        '</tr>'
      );
    }).join('');

    host.innerHTML =
      banners +
      '<div class="filter-bar" aria-label="فلاتر لوحة التحكم">' +
        '<div class="field"><label for="df-pos">نقطة البيع</label><select id="df-pos">' +
          (state.user.role !== 'pos_manager' ? '<option value="all">جميع النقاط</option>' : '') +
          posOptions.map(function (p) {
            return '<option value="' + esc(p.id) + '"' + (state.dashFilters.posId === p.id ? ' selected' : '') + '>' + esc(p.name) + '</option>';
          }).join('') +
        '</select></div>' +
        '<div class="field"><label for="df-fam">عائلة المنتج</label><select id="df-fam"><option value="all">الكل</option>' +
          state.data.product_families.map(function (f) {
            return '<option value="' + esc(f.id) + '"' + (state.dashFilters.familyId === f.id ? ' selected' : '') + '>' + esc(f.name) + '</option>';
          }).join('') +
        '</select></div>' +
        '<div class="field"><label for="df-prod">المنتج</label><select id="df-prod"><option value="all">الكل</option>' +
          state.data.products.map(function (p) {
            return '<option value="' + esc(p.id) + '"' + (state.dashFilters.productId === p.id ? ' selected' : '') + '>' + esc(p.name) + '</option>';
          }).join('') +
        '</select></div>' +
        '<div class="field"><label for="df-cust">العميل</label><select id="df-cust"><option value="all">الكل</option>' +
          state.data.customers.map(function (c) {
            return '<option value="' + esc(c.id) + '"' + (state.dashFilters.customerId === c.id ? ' selected' : '') + '>' + esc(c.name) + '</option>';
          }).join('') +
        '</select></div>' +
        '<div class="field"><label for="df-from">من تاريخ</label><input id="df-from" type="date" value="' + esc(state.dashFilters.dateFrom) + '"/></div>' +
        '<div class="field"><label for="df-to">إلى تاريخ</label><input id="df-to" type="date" value="' + esc(state.dashFilters.dateTo) + '"/></div>' +
        '<button type="button" id="df-reset-btn" class="btn btn-secondary">إعادة ضبط</button>' +
      '</div>' +

      '<div class="kpi-grid">' +
        '<div class="kpi-cell"><div class="kpi-label">صافي رقم الأعمال (بدون ضريبة)</div><div class="kpi-value accent">' + fmtMoney(stats.net_turnover) + '</div><div class="kpi-sub">الضريبة (VAT): ' + fmtMoney(stats.vat_total) + '</div></div>' +
        '<div class="kpi-cell"><div class="kpi-label">إجمالي المبيعات شامل الضريبة</div><div class="kpi-value">' + fmtMoney(stats.gross_turnover) + '</div><div class="kpi-sub">' + stats.count + ' حركة مؤكدة/معلقة</div></div>' +
        '<div class="kpi-cell"><div class="kpi-label">صافي الهامش التشغيلي</div><div class="kpi-value ' + (stats.margin_total >= 0 ? 'green' : 'red') + '">' + fmtMoney(stats.margin_total) + '</div><div class="kpi-sub">نسبة الهامش: ' + fmtMoney(stats.margin_pct) + '%</div></div>' +
        '<div class="kpi-cell"><div class="kpi-label">تكاليف الشحن والتفريغ</div><div class="kpi-value amber">' + fmtMoney(stats.shipping_cost + stats.unloading_cost) + '</div><div class="kpi-sub">شحن ' + fmtMoney(stats.shipping_cost) + ' · تفريغ ' + fmtMoney(stats.unloading_cost) + '</div></div>' +
        '<div class="kpi-cell"><div class="kpi-label">الكميات الواردة</div><div class="kpi-value">' + fmtQty(stats.qty_in) + '</div><div class="kpi-sub">افتتاحي + استلام + تحويل وارد</div></div>' +
        '<div class="kpi-cell"><div class="kpi-label">الكميات الصادرة</div><div class="kpi-value">' + fmtQty(stats.qty_out) + '</div><div class="kpi-sub">مبيعات + تحويل صادر</div></div>' +
        '<div class="kpi-cell"><div class="kpi-label">معاينات التجارة</div><div class="kpi-value">' + stats.inspections + '</div><div class="kpi-sub">حركات خضعت لتفتيش تجاري</div></div>' +
        '<div class="kpi-cell"><div class="kpi-label">تنبيهات المخزون النشطة</div><div class="kpi-value ' + (stockAlerts.total > 0 ? 'red' : 'green') + '">' + stockAlerts.total + '</div><div class="kpi-sub">نقص ' + stockAlerts.low + ' · راكد ' + stockAlerts.stagnant + ' · صلاحية ' + stockAlerts.expiry + '</div></div>' +
      '</div>' +

      '<div class="asym-grid">' +
        '<div class="panel"><div class="panel-header"><h2 class="panel-title">مقارنة الأداء حسب نقاط البيع</h2><span class="panel-meta">السنة المالية ' + esc(fy ? fy.year_label : '') + '</span></div><div class="panel-body">' + buildPosBarChartSvg(visible) + '</div></div>' +
        '<div class="panel"><div class="panel-header"><h2 class="panel-title">ملخص الرقابة والتأخيرات</h2></div><div class="panel-body" style="display:flex;flex-direction:column;gap:12px">' +
          '<div style="display:flex;justify-content:space-between;border-bottom:1px solid var(--border);padding-bottom:8px"><span>تحويلات غير مؤكدة</span><strong class="mono" style="color:var(--red)">' + pendingTransfers.length + '</strong></div>' +
          '<div style="display:flex;justify-content:space-between;border-bottom:1px solid var(--border);padding-bottom:8px"><span>نقص مخزون دون الحد الأدنى</span><strong class="mono" style="color:var(--amber)">' + stockAlerts.low + '</strong></div>' +
          '<div style="display:flex;justify-content:space-between;border-bottom:1px solid var(--border);padding-bottom:8px"><span>تجاوز الحد الأقصى (تكدس)</span><strong class="mono">' + stockAlerts.overflow + '</strong></div>' +
          '<div style="display:flex;justify-content:space-between;border-bottom:1px solid var(--border);padding-bottom:8px"><span>سلع راكدة</span><strong class="mono" style="color:var(--amber)">' + stockAlerts.stagnant + '</strong></div>' +
          '<div style="display:flex;justify-content:space-between;border-bottom:1px solid var(--border);padding-bottom:8px"><span>أصناف منتهية أو قريبة الانتهاء</span><strong class="mono" style="color:var(--red)">' + stockAlerts.expiry + '</strong></div>' +
          (state.user.role === 'admin'
            ? '<div style="display:flex;justify-content:space-between"><span>نقاط لم تسجل حضور اليوم</span><strong class="mono" style="color:' + (missingDaily.length ? 'var(--red)' : 'var(--green)') + '">' + missingDaily.length + '</strong></div>'
            : '') +
          '<button type="button" class="btn btn-secondary btn-sm" data-goto-section="stock">عرض تفاصيل المخزون والتنبيهات</button>' +
        '</div></div>' +
      '</div>' +

      '<div class="panel">' +
        '<div class="panel-header"><h2 class="panel-title">أحدث الحركات المؤكدة والمعلقة</h2><button type="button" class="link-btn" data-goto-section="movements">عرض الكل</button></div>' +
        (recentRows
          ? '<div class="table-wrap"><table class="data-table"><thead><tr><th>رقم المستند</th><th>النوع</th><th>نقطة البيع</th><th>الطرف / الجهة</th><th class="num">الإجمالي</th><th>الحالة</th></tr></thead><tbody>' + recentRows + '</tbody></table></div>'
          : '<div class="empty-state"><div class="empty-state-title">لا توجد حركات مطابقة للفلاتر الحالية</div><div class="empty-state-sub">جرّب تعديل الفترة أو اختيار نقطة بيع أخرى.</div></div>') +
      '</div>';

    ['pos', 'fam', 'prod', 'cust', 'from', 'to'].forEach(function (k) {
      const el = document.getElementById('df-' + k);
      if (!el) return;
      el.addEventListener('change', function () {
        const keyMap = { pos: 'posId', fam: 'familyId', prod: 'productId', cust: 'customerId', from: 'dateFrom', to: 'dateTo' };
        state.dashFilters[keyMap[k]] = el.value;
        renderDashboard(host);
      });
    });

    document.getElementById('df-reset-btn').addEventListener('click', function () {
      state.dashFilters = {
        posId: state.user.role === 'pos_manager' ? state.user.pos_id : 'all',
        customerId: 'all', productId: 'all', familyId: 'all', type: 'all', dateFrom: '', dateTo: '',
      };
      renderDashboard(host);
    });

    host.querySelectorAll('[data-goto-section]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.activeSection = btn.getAttribute('data-goto-section');
        render();
      });
    });
  }

  /* ========================================================================
     2. حركة البضائع (Movements)
     ======================================================================== */
  function renderMovements(host) {
    const visible = filterVisibleMovements(state.data.movements, state.user, state.activeYearId);
    const tabs = [
      { id: 'all', label: 'الكل' },
      { id: 'opening', label: 'الجرد الافتتاحي' },
      { id: 'external_receipt', label: 'الاستلام الخارجي' },
      { id: 'sale', label: 'المبيعات' },
      { id: 'transfer', label: 'التحويلات' },
    ];

    const filtered = visible.filter(function (m) {
      if (state.movementsTab === 'all') return true;
      if (state.movementsTab === 'transfer') {
        return m.movement_type === 'transfer_out' || m.movement_type === 'transfer_in';
      }
      return m.movement_type === state.movementsTab;
    });

    const canCreate = !isYearClosed() && (state.user.role === 'admin' || state.user.role === 'pos_manager');

    const rowsHtml = filtered.map(function (m) {
      const party = m.movement_type === 'sale'
        ? (m.customer_name || '—')
        : (m.movement_type === 'transfer_out' || m.movement_type === 'transfer_in')
          ? (m.movement_type === 'transfer_out' ? 'إلى ' + getPosName(m.target_pos_id) : 'من ' + getPosName(m.target_pos_id))
          : (m.source_party || '—');

      const totalQty = (m.items || []).reduce(function (s, it) { return s + (Number(it.quantity) || 0); }, 0);
      const actions = ['<button type="button" class="link-btn" data-view-mov="' + esc(m.id) + '">عرض</button>'];

      if (!isYearClosed()) {
        // مسؤول نقطة البيع: يعدل/يحذف/يؤكد مسوداته فقط؛ لا يعدل بعد التأكيد
        if (state.user.role === 'pos_manager' && m.pos_id === state.user.pos_id && m.status === 'draft') {
          actions.push('<button type="button" class="link-btn" data-edit-mov="' + esc(m.id) + '">تعديل</button>');
          actions.push('<button type="button" class="link-btn success" data-confirm-mov="' + esc(m.id) + '">تأكيد</button>');
          actions.push('<button type="button" class="link-btn danger" data-del-mov="' + esc(m.id) + '">حذف</button>');
        }
        // استلام التحويل من طرف النقطة المستلمة أو الإدارة
        if (
          m.movement_type === 'transfer_out' &&
          m.status === 'pending_transfer' &&
          (state.user.role === 'admin' || (state.user.role === 'pos_manager' && m.target_pos_id === state.user.pos_id))
        ) {
          actions.push('<button type="button" class="link-btn success" data-receive-trf="' + esc(m.id) + '">تأكيد الاستلام</button>');
        }
        // الإدارة: إلغاء التأكيد لفتح التعديل، أو تعديل/حذف مع تسجيل السبب في التدقيق
        if (state.user.role === 'admin') {
          if (m.status === 'confirmed' || (m.status === 'pending_transfer' && m.movement_type !== 'transfer_out')) {
            actions.push('<button type="button" class="link-btn amber" data-unconfirm-mov="' + esc(m.id) + '">إلغاء التأكيد</button>');
          }
          if (m.status === 'draft' && m.created_by === state.user.id) {
            actions.push('<button type="button" class="link-btn" data-edit-mov="' + esc(m.id) + '">تعديل</button>');
            actions.push('<button type="button" class="link-btn success" data-confirm-mov="' + esc(m.id) + '">تأكيد</button>');
          }
          actions.push('<button type="button" class="link-btn danger" data-del-mov="' + esc(m.id) + '">حذف</button>');
        }
      }

      return (
        '<tr>' +
        '<td class="mono">' + esc(m.doc_number) + '</td>' +
        '<td>' + esc(fmtDate(m.movement_at)) + '</td>' +
        '<td>' + esc(typeLabel(m.movement_type)) + '</td>' +
        '<td>' + esc(getPosName(m.pos_id)) + '</td>' +
        '<td>' + esc(party) + (m.invoice_number ? '<div class="field-hint mono">' + esc(m.invoice_number) + '</div>' : '') + '</td>' +
        '<td class="num">' + fmtQty(totalQty) + '</td>' +
        '<td class="num">' + fmtMoney(m.gross_total) + '</td>' +
        '<td class="num">' + fmtMoney((Number(m.shipping_cost) || 0) + (Number(m.unloading_total) || 0)) + '</td>' +
        '<td><span class="status-text ' + statusClass(m.status) + '">' + esc(statusLabel(m.status)) + '</span></td>' +
        '<td><div class="cell-actions">' + actions.join('') + '</div></td>' +
        '</tr>'
      );
    }).join('');

    host.innerHTML =
      '<div class="section-head">' +
        '<div class="seg-tabs" role="tablist" aria-label="تصنيف الحركات">' +
          tabs.map(function (t) {
            return '<button type="button" role="tab" aria-selected="' + (state.movementsTab === t.id) + '" class="seg-tab' + (state.movementsTab === t.id ? ' active' : '') + '" data-mov-tab="' + esc(t.id) + '">' + esc(t.label) + '</button>';
          }).join('') +
        '</div>' +
        (canCreate
          ? '<div class="head-actions">' +
              (state.user.role === 'admin' ? '<button type="button" class="btn btn-secondary btn-sm" data-new-mov="opening">جرد افتتاحي</button>' : '') +
              '<button type="button" class="btn btn-secondary btn-sm" data-new-mov="external_receipt">استلام خارجي</button>' +
              '<button type="button" class="btn btn-secondary btn-sm" data-new-mov="transfer_out">تحويل بين نقاط</button>' +
              '<button type="button" class="btn btn-primary btn-sm" data-new-mov="sale">فاتورة مبيعات</button>' +
            '</div>'
          : '') +
      '</div>' +

      (state.user.role === 'admin'
        ? '<div class="inline-alert alert-neutral">تنبيه خصوصية: الحركات غير المؤكدة (المسودات) المسجلة لدى مسؤولي نقاط البيع تظل مخفية تماماً عن الإدارة والزوار حتى يقوم مسؤول النقطة بتأكيدها.</div>'
        : state.user.role === 'visitor'
          ? '<div class="inline-alert alert-neutral">حساب زائر: تُعرض الحركات المؤكدة فقط للنقاط المصرح لك بها بدون صلاحية تعديل.</div>'
          : '') +

      '<div class="panel">' +
        (rowsHtml
          ? '<div class="table-wrap"><table class="data-table"><thead><tr><th>رقم المستند</th><th>التاريخ</th><th>النوع</th><th>النقطة</th><th>الطرف / الفاتورة</th><th class="num">الكمية</th><th class="num">الإجمالي</th><th class="num">شحن+تفريغ</th><th>الحالة</th><th>إجراءات</th></tr></thead><tbody>' + rowsHtml + '</tbody></table></div>'
          : '<div class="empty-state"><div class="empty-state-title">لا توجد حركات في هذا التصنيف</div><div class="empty-state-sub">ابدأ بتسجيل استلام خارجي أو فاتورة مبيعات أو تحويل جديد.</div></div>') +
      '</div>';

    host.querySelectorAll('[data-mov-tab]').forEach(function (b) {
      b.addEventListener('click', function () {
        state.movementsTab = b.getAttribute('data-mov-tab');
        renderMovements(host);
      });
    });

    host.querySelectorAll('[data-new-mov]').forEach(function (b) {
      b.addEventListener('click', function () {
        openMovementModal(null, b.getAttribute('data-new-mov'));
      });
    });

    host.querySelectorAll('[data-view-mov]').forEach(function (b) {
      b.addEventListener('click', function () { openMovementDetailsModal(b.getAttribute('data-view-mov')); });
    });

    host.querySelectorAll('[data-edit-mov]').forEach(function (b) {
      b.addEventListener('click', function () {
        const mov = state.data.movements.find(function (x) { return x.id === b.getAttribute('data-edit-mov'); });
        if (mov) openMovementModal(mov, mov.movement_type);
      });
    });

    host.querySelectorAll('[data-confirm-mov]').forEach(function (b) {
      b.addEventListener('click', function () { confirmMovement(b.getAttribute('data-confirm-mov')); });
    });

    host.querySelectorAll('[data-receive-trf]').forEach(function (b) {
      b.addEventListener('click', function () { confirmTransferReceipt(b.getAttribute('data-receive-trf')); });
    });

    host.querySelectorAll('[data-unconfirm-mov]').forEach(function (b) {
      b.addEventListener('click', function () { openUnconfirmModal(b.getAttribute('data-unconfirm-mov')); });
    });

    host.querySelectorAll('[data-del-mov]').forEach(function (b) {
      b.addEventListener('click', function () { openDeleteMovementModal(b.getAttribute('data-del-mov')); });
    });
  }

  function confirmMovement(id) {
    const mov = state.data.movements.find(function (m) { return m.id === id; });
    if (!mov) return;

    if (mov.movement_type === 'transfer_out') {
      mov.status = 'pending_transfer';
      mov.confirmed_by = state.user.id;
      mov.confirmed_at = new Date().toISOString();
      state.data.notifications.unshift({
        id: uuid(),
        tone: 'red',
        title: 'تحويل غير مؤكد: ' + mov.doc_number,
        body: 'تم إرسال تحويل من ' + getPosName(mov.pos_id) + ' إلى ' + getPosName(mov.target_pos_id) + ' — بانتظار تأكيد المستلم.',
        pos_id: mov.pos_id,
        target_pos_id: mov.target_pos_id,
        movement_id: mov.id,
        for_admin: true,
        is_read: false,
        created_at: new Date().toISOString(),
      });
      toast('تم إرسال التحويل وإصدار إشعار أحمر بانتظار تأكيد النقطة المستلمة.', 'warning');
    } else {
      mov.status = 'confirmed';
      mov.confirmed_by = state.user.id;
      mov.confirmed_at = new Date().toISOString();
      toast('تم تأكيد الحركة وقفل التعديل بنجاح.', 'success');
    }

    addAudit('confirm', 'movement', mov.id, mov.pos_id, '', { doc_number: mov.doc_number, status: mov.status });
    commitOp({ kind: 'confirm_movement', movement_id: mov.id });
    render();
  }

  function confirmTransferReceipt(transferOutId) {
    const outMov = state.data.movements.find(function (m) { return m.id === transferOutId; });
    if (!outMov || outMov.status !== 'pending_transfer') return;

    outMov.status = 'confirmed';
    const inMov = {
      id: uuid(),
      fiscal_year_id: outMov.fiscal_year_id,
      doc_number: outMov.doc_number + '-IN',
      doc_number_manual: false,
      movement_type: 'transfer_in',
      status: 'confirmed',
      pos_id: outMov.target_pos_id,
      target_pos_id: outMov.pos_id,
      linked_transfer_id: outMov.id,
      customer_id: null,
      customer_name: '',
      invoice_number: '',
      driver_name: outMov.driver_name,
      truck_number: outMov.truck_number,
      source_party: getPosName(outMov.pos_id),
      shipping_cost: 0,
      unloading_total: 0,
      net_total: outMov.net_total,
      vat_total: 0,
      gross_total: outMov.gross_total,
      cost_total: outMov.cost_total,
      margin_total: 0,
      trade_inspection: false,
      trade_inspection_notes: '',
      notes: 'استلام مؤكد للتحويل ' + outMov.doc_number,
      movement_at: new Date().toISOString(),
      created_by: state.user.id,
      confirmed_by: state.user.id,
      confirmed_at: new Date().toISOString(),
      items: (outMov.items || []).map(function (it) {
        return Object.assign({}, it, { id: uuid() });
      }),
    };
    state.data.movements.unshift(inMov);

    (state.data.notifications || []).forEach(function (n) {
      if (n.movement_id === outMov.id && n.tone === 'red') n.is_read = true;
    });
    state.data.notifications.unshift({
      id: uuid(),
      tone: 'green',
      title: 'تم تأكيد استلام التحويل: ' + outMov.doc_number,
      body: 'أكدت نقطة ' + getPosName(outMov.target_pos_id) + ' استلام الشحنة وتم تحديث أرصدة الطرفين.',
      pos_id: outMov.pos_id,
      target_pos_id: outMov.target_pos_id,
      movement_id: outMov.id,
      for_admin: true,
      is_read: false,
      created_at: new Date().toISOString(),
    });

    addAudit('confirm_transfer_receipt', 'movement', outMov.id, outMov.target_pos_id, '', { doc_number: outMov.doc_number });
    commitOp({ kind: 'confirm_transfer_receipt', movement_id: outMov.id });
    toast('تم تأكيد استلام التحويل وإرسال إشعار أخضر للإدارة والطرفين.', 'success');
    render();
  }

  function openUnconfirmModal(movId) {
    const mov = state.data.movements.find(function (m) { return m.id === movId; });
    if (!mov) return;
    openModal('إلغاء تأكيد الحركة ' + mov.doc_number,
      '<form id="unconfirm-form" class="stack-form">' +
        '<p class="section-sub">سيؤدي إلغاء التأكيد إلى إعادة فتح الحركة للتعديل من قِبل مسؤول نقطة البيع مع تسجيل السبب في سجل التدقيق.</p>' +
        '<div class="field"><label for="unconfirm-reason">سبب إلغاء التأكيد</label><textarea id="unconfirm-reason" required placeholder="مثال: تصحيح كمية الصنف أو رقم الفاتورة"></textarea></div>' +
        '<div class="form-actions"><button type="button" class="btn btn-secondary" data-close-modal>إلغاء</button><button type="submit" class="btn btn-primary">تأكيد إعادة الفتح</button></div>' +
      '</form>'
    );
    document.getElementById('unconfirm-form').addEventListener('submit', function (e) {
      e.preventDefault();
      const reason = document.getElementById('unconfirm-reason').value.trim();
      mov.status = 'draft';
      mov.unconfirmed_by = state.user.id;
      mov.unconfirmed_at = new Date().toISOString();
      mov.unconfirm_reason = reason;
      addAudit('unconfirm', 'movement', mov.id, mov.pos_id, reason, { doc_number: mov.doc_number });
      commitOp({ kind: 'unconfirm_movement', movement_id: mov.id, reason: reason });
      closeModal();
      toast('تم إلغاء تأكيد الحركة وإتاحتها للتعديل.', 'success');
      render();
    });
  }

  function openDeleteMovementModal(movId) {
    const mov = state.data.movements.find(function (m) { return m.id === movId; });
    if (!mov) return;
    openModal('حذف الحركة ' + mov.doc_number,
      '<form id="del-mov-form" class="stack-form">' +
        '<div class="inline-alert alert-danger">سيتم حذف هذه الحركة نهائياً وتوثيق العملية في سجل التدقيق.</div>' +
        '<div class="field"><label for="del-reason">سبب الحذف</label><input id="del-reason" required placeholder="أدخل سبب الحذف"/></div>' +
        '<div class="form-actions"><button type="button" class="btn btn-secondary" data-close-modal>إلغاء</button><button type="submit" class="btn btn-danger">حذف نهائي</button></div>' +
      '</form>'
    );
    document.getElementById('del-mov-form').addEventListener('submit', function (e) {
      e.preventDefault();
      const reason = document.getElementById('del-reason').value.trim();
      state.data.movements = state.data.movements.filter(function (x) { return x.id !== movId; });
      addAudit('delete', 'movement', mov.id, mov.pos_id, reason, { doc_number: mov.doc_number, type: mov.movement_type });
      commitOp({ kind: 'delete_movement', movement_id: mov.id });
      closeModal();
      toast('تم حذف الحركة وتوثيقها في سجل التدقيق.', 'success');
      render();
    });
  }

  function openMovementDetailsModal(movId) {
    const m = state.data.movements.find(function (x) { return x.id === movId; });
    if (!m) return;
    const itemRows = (m.items || []).map(function (it) {
      const p = getProduct(it.product_id);
      return (
        '<tr>' +
        '<td>' + esc(p ? p.name : it.product_id) + (it.batch_number ? '<div class="field-hint mono">' + esc(it.batch_number) + '</div>' : '') + '</td>' +
        '<td class="num">' + fmtQty(it.quantity) + '</td>' +
        '<td class="num">' + fmtMoney(it.unit_price) + '</td>' +
        '<td class="num">' + fmtMoney(it.net_amount) + '</td>' +
        '<td class="num">' + fmtMoney(it.vat_amount) + '</td>' +
        '<td class="num">' + fmtMoney(it.unloading_total) + (it.unloading_party ? '<div class="field-hint">' + esc(it.unloading_party) + '</div>' : '') + '</td>' +
        '<td>' + esc(it.expiry_date || '—') + '</td>' +
        '</tr>'
      );
    }).join('');

    openModal('تفاصيل المستند ' + m.doc_number,
      '<div class="stack-form">' +
        '<div class="form-grid-3">' +
          '<div><div class="field-hint">نوع الحركة</div><strong>' + esc(typeLabel(m.movement_type)) + '</strong></div>' +
          '<div><div class="field-hint">الحالة</div><span class="status-text ' + statusClass(m.status) + '">' + esc(statusLabel(m.status)) + '</span></div>' +
          '<div><div class="field-hint">التاريخ والوقت</div><strong class="mono">' + esc(fmtDateTime(m.movement_at)) + '</strong></div>' +
          '<div><div class="field-hint">نقطة البيع</div><strong>' + esc(getPosName(m.pos_id)) + '</strong></div>' +
          (m.target_pos_id ? '<div><div class="field-hint">النقطة المقابلة</div><strong>' + esc(getPosName(m.target_pos_id)) + '</strong></div>' : '') +
          (m.customer_name ? '<div><div class="field-hint">العميل</div><strong>' + esc(m.customer_name) + '</strong></div>' : '') +
          (m.source_party ? '<div><div class="field-hint">الجهة الموردة</div><strong>' + esc(m.source_party) + '</strong></div>' : '') +
          (m.invoice_number ? '<div><div class="field-hint">رقم الفاتورة</div><strong class="mono">' + esc(m.invoice_number) + '</strong></div>' : '') +
          (m.driver_name ? '<div><div class="field-hint">السائق</div><strong>' + esc(m.driver_name) + '</strong></div>' : '') +
          (m.truck_number ? '<div><div class="field-hint">رقم الشاحنة</div><strong class="mono">' + esc(m.truck_number) + '</strong></div>' : '') +
        '</div>' +
        (m.trade_inspection ? '<div class="inline-alert alert-success">خضعت لمعاينة تجارية: ' + esc(m.trade_inspection_notes || 'سليمة') + '</div>' : '') +
        (m.notes ? '<div class="inline-alert alert-neutral">' + esc(m.notes) + '</div>' : '') +
        '<div class="table-wrap"><table class="data-table"><thead><tr><th>الصنف</th><th class="num">الكمية</th><th class="num">السعر</th><th class="num">الصافي</th><th class="num">الضريبة</th><th class="num">التفريغ</th><th>الصلاحية</th></tr></thead><tbody>' + itemRows + '</tbody></table></div>' +
        '<div class="totals-strip">' +
          '<div class="totals-item"><span>الصافي:</span><strong>' + fmtMoney(m.net_total) + '</strong></div>' +
          '<div class="totals-item"><span>الضريبة:</span><strong>' + fmtMoney(m.vat_total) + '</strong></div>' +
          '<div class="totals-item"><span>الشحن:</span><strong>' + fmtMoney(m.shipping_cost) + '</strong></div>' +
          '<div class="totals-item"><span>التفريغ:</span><strong>' + fmtMoney(m.unloading_total) + '</strong></div>' +
          '<div class="totals-item"><span>الإجمالي:</span><strong>' + fmtMoney(m.gross_total) + '</strong></div>' +
        '</div>' +
      '</div>'
    );
  }

  function openMovementModal(existing, defaultType) {
    const fy = getActiveYear();
    const movType = existing ? existing.movement_type : (defaultType || (state.user.role === 'admin' ? 'opening' : 'sale'));
    const defaultPosId = existing
      ? existing.pos_id
      : (state.user.role === 'pos_manager' ? state.user.pos_id : (state.data.pos_locations[0] ? state.data.pos_locations[0].id : ''));
    const autoDoc = existing ? existing.doc_number : generateDocNumber(movType, state.data.movements, fy ? fy.year_label : '2026');
    const localDateTime = existing
      ? new Date(existing.movement_at).toISOString().slice(0, 16)
      : new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);

    const draft = {
      type: movType,
      pos_id: defaultPosId,
      target_pos_id: existing ? (existing.target_pos_id || '') : '',
      items: existing && existing.items && existing.items.length
        ? existing.items.map(function (it) { return Object.assign({}, it); })
        : [{
          product_id: state.data.products[0] ? state.data.products[0].id : '',
          quantity: 1,
          unit_price: state.data.products[0] ? (movType === 'sale' ? state.data.products[0].sale_price : state.data.products[0].buy_price) : 0,
          unit_cost: state.data.products[0] ? state.data.products[0].buy_price : 0,
          vat_rate: state.data.products[0] ? state.data.products[0].vat_rate : 15,
          batch_number: '',
          expiry_date: '',
          unloading_party: '',
          unloading_qty: 0,
          unloading_unit_price: 0,
        }],
    };

    function renderFormBody() {
      const isSale = draft.type === 'sale';
      const isTransfer = draft.type === 'transfer_out';
      const isReceipt = draft.type === 'external_receipt';
      const customersForPos = state.data.customers.filter(function (c) { return c.pos_id === draft.pos_id && c.is_active !== false; });
      const totals = computeMovementTotals(draft.items, Number((document.getElementById('mf-ship') || {}).value || (existing ? existing.shipping_cost : 0)), draft.type);

      const posOpts = (state.user.role === 'pos_manager'
        ? state.data.pos_locations.filter(function (p) { return p.id === state.user.pos_id; })
        : state.data.pos_locations).map(function (p) {
        return '<option value="' + esc(p.id) + '"' + (draft.pos_id === p.id ? ' selected' : '') + '>' + esc(p.name) + '</option>';
      }).join('');

      const targetOpts = state.data.pos_locations.filter(function (p) { return p.id !== draft.pos_id; }).map(function (p) {
        return '<option value="' + esc(p.id) + '"' + (draft.target_pos_id === p.id ? ' selected' : '') + '>' + esc(p.name) + '</option>';
      }).join('');

      const itemsHtml = draft.items.map(function (it, idx) {
        const prodOpts = state.data.products.map(function (p) {
          return '<option value="' + esc(p.id) + '"' + (it.product_id === p.id ? ' selected' : '') + '>' + esc(p.name) + '</option>';
        }).join('');
        return (
          '<div class="line-item-row" data-idx="' + idx + '">' +
            '<div class="field" style="grid-column:span 2"><label>المنتج</label><select data-li="product_id" data-i="' + idx + '">' + prodOpts + '</select></div>' +
            '<div class="field"><label>الكمية</label><input type="number" step="0.01" min="0.01" data-li="quantity" data-i="' + idx + '" value="' + esc(it.quantity) + '"/></div>' +
            '<div class="field"><label>سعر الوحدة</label><input type="number" step="0.01" min="0" data-li="unit_price" data-i="' + idx + '" value="' + esc(it.unit_price) + '"/></div>' +
            '<div class="field"><label>' + (isSale ? 'ضريبة %' : 'تاريخ الصلاحية') + '</label>' +
              (isSale
                ? '<input type="number" step="0.1" min="0" max="100" data-li="vat_rate" data-i="' + idx + '" value="' + esc(it.vat_rate) + '"/>'
                : '<input type="date" data-li="expiry_date" data-i="' + idx + '" value="' + esc(it.expiry_date || '') + '"/>') +
            '</div>' +
            '<div class="field"><button type="button" class="btn btn-danger btn-sm" data-rm-item="' + idx + '"' + (draft.items.length === 1 ? ' disabled' : '') + '>إزالة</button></div>' +
            (isReceipt
              ? '<div class="line-item-sub">' +
                  '<div class="field"><label>جهة التفريغ</label><input data-li="unloading_party" data-i="' + idx + '" value="' + esc(it.unloading_party || '') + '" placeholder="اسم المقاول/الجهة"/></div>' +
                  '<div class="field"><label>كمية التفريغ</label><input type="number" step="0.01" min="0" data-li="unloading_qty" data-i="' + idx + '" value="' + esc(it.unloading_qty || 0) + '"/></div>' +
                  '<div class="field"><label>سعر التفريغ/وحدة</label><input type="number" step="0.01" min="0" data-li="unloading_unit_price" data-i="' + idx + '" value="' + esc(it.unloading_unit_price || 0) + '"/></div>' +
                  '<div class="field"><label>رقم التشغيلة</label><input data-li="batch_number" data-i="' + idx + '" value="' + esc(it.batch_number || '') + '" placeholder="Batch"/></div>' +
                '</div>'
              : '') +
          '</div>'
        );
      }).join('');

      document.getElementById('modal-body').innerHTML =
        '<form id="movement-form" class="stack-form">' +
          '<div class="form-grid-3">' +
            '<div class="field"><label for="mf-type">نوع الحركة</label><select id="mf-type"' + (existing ? ' disabled' : '') + '>' +
              (state.user.role === 'admin' ? '<option value="opening"' + (draft.type === 'opening' ? ' selected' : '') + '>جرد افتتاحي</option>' : '') +
              '<option value="external_receipt"' + (draft.type === 'external_receipt' ? ' selected' : '') + '>استلام خارجي (ليس تحويلاً)</option>' +
              '<option value="sale"' + (draft.type === 'sale' ? ' selected' : '') + '>مبيعات / صادر</option>' +
              '<option value="transfer_out"' + (draft.type === 'transfer_out' ? ' selected' : '') + '>تحويل إلى نقطة أخرى</option>' +
            '</select></div>' +
            '<div class="field"><label for="mf-pos">نقطة البيع</label><select id="mf-pos"' + (existing ? ' disabled' : '') + '>' + posOpts + '</select></div>' +
            '<div class="field"><label for="mf-doc">رقم المستند (تلقائي / يدوي)</label><input id="mf-doc" class="mono" value="' + esc(autoDoc) + '" required/></div>' +
            '<div class="field"><label for="mf-date">التاريخ والوقت (تلقائي / يدوي)</label><input id="mf-date" type="datetime-local" value="' + esc(localDateTime) + '" required/></div>' +
            (isTransfer
              ? '<div class="field"><label for="mf-target">النقطة المستلمة</label><select id="mf-target" required><option value="">اختر النقطة المستلمة</option>' + targetOpts + '</select></div>'
              : isSale
                ? '<div class="field"><label for="mf-cust">العميل (المسجل من الإدارة)</label><select id="mf-cust" required><option value="">اختر العميل</option>' +
                    customersForPos.map(function (c) {
                      return '<option value="' + esc(c.id) + '"' + (existing && existing.customer_id === c.id ? ' selected' : '') + '>' + esc(c.name) + '</option>';
                    }).join('') +
                  '</select>' + (customersForPos.length === 0 ? '<span class="field-hint" style="color:var(--red)">لا يوجد عملاء مسجلون لهذه النقطة — فقط الإدارة تضيف العملاء.</span>' : '') + '</div>'
                : '<div class="field"><label for="mf-source">الجهة / المورد الخارجي</label><input id="mf-source" value="' + esc(existing ? existing.source_party : '') + '" placeholder="اسم المورد"/></div>') +
            '<div class="field"><label for="mf-inv">رقم الفاتورة</label><input id="mf-inv" class="mono" value="' + esc(existing ? existing.invoice_number : '') + '" placeholder="اختياري"/></div>' +
            '<div class="field"><label for="mf-driver">اسم السائق</label><input id="mf-driver" value="' + esc(existing ? existing.driver_name : '') + '" placeholder="اسم السائق"/></div>' +
            '<div class="field"><label for="mf-truck">رقم الشاحنة</label><input id="mf-truck" value="' + esc(existing ? existing.truck_number : '') + '" placeholder="لوحة الشاحنة"/></div>' +
            '<div class="field"><label for="mf-ship">تكلفة الشحن</label><input id="mf-ship" type="number" step="0.01" min="0" value="' + esc(existing ? existing.shipping_cost : 0) + '"/></div>' +
          '</div>' +

          '<div class="line-items-wrap">' +
            '<div class="line-items-header"><span>الأصناف والكميات</span><button type="button" id="add-item-btn" class="btn btn-secondary btn-sm">إضافة صنف</button></div>' +
            itemsHtml +
            '<div class="totals-strip" id="mf-totals-strip">' +
              '<div class="totals-item"><span>الصافي:</span><strong>' + fmtMoney(totals.net_total) + '</strong></div>' +
              '<div class="totals-item"><span>الضريبة:</span><strong>' + fmtMoney(totals.vat_total) + '</strong></div>' +
              '<div class="totals-item"><span>التفريغ:</span><strong>' + fmtMoney(totals.unloading_total) + '</strong></div>' +
              '<div class="totals-item"><span>الإجمالي:</span><strong>' + fmtMoney(totals.gross_total) + '</strong></div>' +
            '</div>' +
          '</div>' +

          '<div class="form-grid">' +
            '<div class="field"><label class="checkbox-row"><input type="checkbox" id="mf-insp"' + (existing && existing.trade_inspection ? ' checked' : '') + '/> خضعت لمعاينة تجارية</label><input id="mf-insp-note" value="' + esc(existing ? existing.trade_inspection_notes : '') + '" placeholder="ملاحظات المعاينة إن وجدت"/></div>' +
            '<div class="field"><label for="mf-notes">ملاحظات إضافية</label><input id="mf-notes" value="' + esc(existing ? existing.notes : '') + '" placeholder="ملاحظات على المستند"/></div>' +
          '</div>' +

          '<div class="form-actions">' +
            '<button type="button" class="btn btn-secondary" data-close-modal>إلغاء</button>' +
            '<button type="submit" class="btn btn-primary">' + (existing ? 'حفظ التعديلات' : 'حفظ كمسودة غير مؤكدة') + '</button>' +
          '</div>' +
        '</form>';

      wireMovementFormListeners();
    }

    function updateTotalsOnly() {
      const ship = Number((document.getElementById('mf-ship') || {}).value || 0);
      const t = computeMovementTotals(draft.items, ship, draft.type);
      const strip = document.getElementById('mf-totals-strip');
      if (strip) {
        strip.innerHTML =
          '<div class="totals-item"><span>الصافي:</span><strong>' + fmtMoney(t.net_total) + '</strong></div>' +
          '<div class="totals-item"><span>الضريبة:</span><strong>' + fmtMoney(t.vat_total) + '</strong></div>' +
          '<div class="totals-item"><span>التفريغ:</span><strong>' + fmtMoney(t.unloading_total) + '</strong></div>' +
          '<div class="totals-item"><span>الإجمالي:</span><strong>' + fmtMoney(t.gross_total) + '</strong></div>';
      }
    }

    function wireMovementFormListeners() {
      document.querySelectorAll('[data-close-modal]').forEach(function (b) { b.addEventListener('click', closeModal); });
      const typeSel = document.getElementById('mf-type');
      if (typeSel) {
        typeSel.addEventListener('change', function () {
          draft.type = typeSel.value;
          draft.items.forEach(function (it) {
            const p = getProduct(it.product_id);
            if (p) {
              it.unit_price = draft.type === 'sale' ? p.sale_price : p.buy_price;
              it.unit_cost = p.buy_price;
              it.vat_rate = p.vat_rate;
            }
          });
          renderFormBody();
        });
      }
      const posSel = document.getElementById('mf-pos');
      if (posSel) {
        posSel.addEventListener('change', function () {
          draft.pos_id = posSel.value;
          draft.target_pos_id = '';
          renderFormBody();
        });
      }
      const targetSel = document.getElementById('mf-target');
      if (targetSel) targetSel.addEventListener('change', function () { draft.target_pos_id = targetSel.value; });

      document.getElementById('mf-ship').addEventListener('input', updateTotalsOnly);

      document.getElementById('add-item-btn').addEventListener('click', function () {
        const p = state.data.products[0];
        draft.items.push({
          product_id: p ? p.id : '',
          quantity: 1,
          unit_price: p ? (draft.type === 'sale' ? p.sale_price : p.buy_price) : 0,
          unit_cost: p ? p.buy_price : 0,
          vat_rate: p ? p.vat_rate : 15,
          batch_number: '', expiry_date: '', unloading_party: '', unloading_qty: 0, unloading_unit_price: 0,
        });
        renderFormBody();
      });

      document.querySelectorAll('[data-rm-item]').forEach(function (b) {
        b.addEventListener('click', function () {
          const i = Number(b.getAttribute('data-rm-item'));
          if (draft.items.length > 1) {
            draft.items.splice(i, 1);
            renderFormBody();
          }
        });
      });

      document.querySelectorAll('[data-li]').forEach(function (el) {
        const evt = el.tagName === 'SELECT' ? 'change' : 'input';
        el.addEventListener(evt, function () {
          const i = Number(el.getAttribute('data-i'));
          const field = el.getAttribute('data-li');
          draft.items[i][field] = el.type === 'number' ? Number(el.value) : el.value;
          if (field === 'product_id') {
            const p = getProduct(el.value);
            if (p) {
              draft.items[i].unit_price = draft.type === 'sale' ? p.sale_price : p.buy_price;
              draft.items[i].unit_cost = p.buy_price;
              draft.items[i].vat_rate = p.vat_rate;
              renderFormBody();
              return;
            }
          }
          updateTotalsOnly();
        });
      });

      document.getElementById('movement-form').addEventListener('submit', function (e) {
        e.preventDefault();
        const docNumber = document.getElementById('mf-doc').value.trim();
        const movAtRaw = document.getElementById('mf-date').value;
        const ship = Number(document.getElementById('mf-ship').value) || 0;
        const custEl = document.getElementById('mf-cust');
        const custId = custEl ? custEl.value : null;
        const custObj = custId ? state.data.customers.find(function (c) { return c.id === custId; }) : null;
        const sourceEl = document.getElementById('mf-source');

        if (draft.type === 'transfer_out' && (!draft.target_pos_id || draft.target_pos_id === draft.pos_id)) {
          toast('يرجى اختيار نقطة بيع مستلمة مختلفة عن النقطة المرسلة.', 'error');
          return;
        }
        if (draft.type === 'sale' && !custId) {
          toast('يرجى اختيار عميل مسجل لهذه النقطة.', 'error');
          return;
        }

        const totals = computeMovementTotals(draft.items, ship, draft.type);
        const mov = {
          id: existing ? existing.id : uuid(),
          fiscal_year_id: state.activeYearId,
          doc_number: docNumber || autoDoc,
          doc_number_manual: docNumber !== autoDoc,
          movement_type: draft.type,
          status: existing ? existing.status : 'draft',
          pos_id: draft.pos_id,
          target_pos_id: draft.type === 'transfer_out' ? draft.target_pos_id : null,
          customer_id: draft.type === 'sale' ? custId : null,
          customer_name: custObj ? custObj.name : '',
          invoice_number: document.getElementById('mf-inv').value.trim(),
          driver_name: document.getElementById('mf-driver').value.trim(),
          truck_number: document.getElementById('mf-truck').value.trim(),
          source_party: sourceEl ? sourceEl.value.trim() : '',
          shipping_cost: totals.shipping_cost,
          unloading_total: totals.unloading_total,
          net_total: totals.net_total,
          vat_total: totals.vat_total,
          gross_total: totals.gross_total,
          cost_total: totals.cost_total,
          margin_total: totals.margin_total,
          trade_inspection: document.getElementById('mf-insp').checked,
          trade_inspection_notes: document.getElementById('mf-insp-note').value.trim(),
          notes: document.getElementById('mf-notes').value.trim(),
          movement_at: movAtRaw ? new Date(movAtRaw).toISOString() : new Date().toISOString(),
          created_by: existing ? existing.created_by : state.user.id,
          confirmed_by: existing ? existing.confirmed_by : null,
          confirmed_at: existing ? existing.confirmed_at : null,
          items: totals.items,
        };

        if (existing) {
          const idx = state.data.movements.findIndex(function (x) { return x.id === existing.id; });
          if (idx !== -1) state.data.movements[idx] = mov;
          addAudit('update', 'movement', mov.id, mov.pos_id, '', { doc_number: mov.doc_number });
        } else {
          state.data.movements.unshift(mov);
          addAudit('create', 'movement', mov.id, mov.pos_id, '', { doc_number: mov.doc_number, type: mov.movement_type });
        }

        commitOp({ kind: 'upsert_movement', data: mov });
        closeModal();
        toast(existing ? 'تم تحديث الحركة بنجاح.' : 'تم حفظ الحركة كمسودة غير مؤكدة. اضغط "تأكيد" لاعتمادها.', 'success');
        render();
      });
    }

    openModal(existing ? 'تعديل حركة ' + existing.doc_number : 'تسجيل حركة بضائع جديدة', '');
    renderFormBody();
  }

  /* ========================================================================
     3. المخزون والتنبيهات (Stock, Overflow, Stagnant, Expiry, Low-stock)
     ======================================================================== */
  function renderStock(host) {
    const rows = getStockBalancesForUser();
    const tabs = [
      { id: 'all', label: 'جميع الأرصدة (' + rows.length + ')' },
      { id: 'low', label: 'نقص مخزون (' + rows.filter(function (r) { return r.low_stock; }).length + ')' },
      { id: 'overflow', label: 'تجاوز الحد (' + rows.filter(function (r) { return r.overflow; }).length + ')' },
      { id: 'stagnant', label: 'سلع راكدة (' + rows.filter(function (r) { return r.stagnant; }).length + ')' },
      { id: 'expiry', label: 'تتبع الصلاحية (' + rows.filter(function (r) { return r.expired || r.expiring_soon; }).length + ')' },
    ];

    const filtered = rows.filter(function (r) {
      if (state.stockTab === 'low') return r.low_stock;
      if (state.stockTab === 'overflow') return r.overflow;
      if (state.stockTab === 'stagnant') return r.stagnant;
      if (state.stockTab === 'expiry') return r.expired || r.expiring_soon;
      return true;
    });

    const trs = filtered.map(function (r) {
      const flags = [];
      if (r.expired) flags.push('<span class="status-text status-pending">منتهي الصلاحية</span>');
      else if (r.expiring_soon) flags.push('<span class="status-text status-draft">ينتهي خلال ' + r.days_to_expiry + ' يوم</span>');
      if (r.low_stock) flags.push('<span class="status-text status-pending">نقص مخزون</span>');
      if (r.overflow) flags.push('<span class="status-text status-draft">تجاوز الحد</span>');
      if (r.stagnant) flags.push('<span class="status-text status-draft">راكد</span>');
      if (flags.length === 0) flags.push('<span class="status-text status-confirmed">مستقر</span>');

      return (
        '<tr>' +
        '<td class="mono">' + esc(r.sku) + '</td>' +
        '<td><strong>' + esc(r.product_name) + '</strong><div class="field-hint">' + esc(getFamilyName(r.family_id)) + '</div></td>' +
        '<td>' + esc(r.pos_name) + '</td>' +
        '<td class="num">' + fmtQty(r.available_qty) + ' ' + esc(r.unit) + '</td>' +
        '<td class="num">' + fmtQty(r.pending_out_qty) + ' / ' + fmtQty(r.pending_in_qty) + '</td>' +
        '<td class="num">' + fmtMoney(r.stock_value) + '</td>' +
        '<td>' + esc(r.nearest_expiry || '—') + '</td>' +
        '<td>' + (r.last_out_at ? fmtDate(r.last_out_at) : 'لا حركة بيع') + '</td>' +
        '<td>' + flags.join(' · ') + '</td>' +
        '</tr>'
      );
    }).join('');

    host.innerHTML =
      '<div class="section-head">' +
        '<div class="seg-tabs" role="tablist">' +
          tabs.map(function (t) {
            return '<button type="button" class="seg-tab' + (state.stockTab === t.id ? ' active' : '') + '" data-st-tab="' + esc(t.id) + '">' + esc(t.label) + '</button>';
          }).join('') +
        '</div>' +
      '</div>' +
      '<div class="panel">' +
        (trs
          ? '<div class="table-wrap"><table class="data-table"><thead><tr><th>الرمز</th><th>المنتج</th><th>نقطة البيع</th><th class="num">المتاح الفعلي</th><th class="num">قيد التحويل (ص/و)</th><th class="num">قيمة المخزون</th><th>أقرب صلاحية</th><th>آخر خروج</th><th>الحالة</th></tr></thead><tbody>' + trs + '</tbody></table></div>'
          : '<div class="empty-state"><div class="empty-state-title">لا توجد أصناف ضمن هذا التصنيف</div><div class="empty-state-sub">الأرصدة تحتسب فقط من الحركات المؤكدة في السنة المالية المختارة.</div></div>') +
      '</div>';

    host.querySelectorAll('[data-st-tab]').forEach(function (b) {
      b.addEventListener('click', function () {
        state.stockTab = b.getAttribute('data-st-tab');
        renderStock(host);
      });
    });
  }

  /* ========================================================================
     4. تأكيد الحضور اليومي / تصريح عدم الحركة
     ======================================================================== */
  function renderDaily(host) {
    const today = new Date().toISOString().slice(0, 10);
    const list = (state.data.daily_declarations || []).filter(function (d) {
      if (d.fiscal_year_id !== state.activeYearId) return false;
      if (state.user.role === 'pos_manager') return d.pos_id === state.user.pos_id;
      if (state.user.role === 'visitor') return (state.user.permitted_pos_ids || []).indexOf(d.pos_id) !== -1;
      return true;
    });

    const myDoneToday = state.user.role === 'pos_manager' && list.some(function (d) {
      return d.pos_id === state.user.pos_id && d.declaration_date === today;
    });

    const complianceRows = (state.data.pos_locations || []).filter(function (p) {
      if (state.user.role === 'pos_manager') return p.id === state.user.pos_id;
      if (state.user.role === 'visitor') return (state.user.permitted_pos_ids || []).indexOf(p.id) !== -1;
      return true;
    }).map(function (pos) {
      const rec = list.find(function (d) { return d.pos_id === pos.id && d.declaration_date === today; });
      return (
        '<tr>' +
        '<td><strong>' + esc(pos.name) + '</strong></td>' +
        '<td>' + esc(today) + '</td>' +
        '<td>' + (rec
          ? '<span class="status-text status-confirmed">' + (rec.declaration_type === 'presence' ? 'تأكيد حضور' : 'تصريح عدم حركة') + '</span>'
          : '<span class="status-text status-pending">متأخر — لم يسجل بعد</span>') + '</td>' +
        '<td>' + esc(rec ? rec.notes : '—') + '</td>' +
        '</tr>'
      );
    }).join('');

    host.innerHTML =
      (state.user.role === 'pos_manager' && !isYearClosed()
        ? '<div class="panel"><div class="panel-header"><h2 class="panel-title">التسجيل اليومي ليوم ' + esc(today) + '</h2></div><div class="panel-body">' +
            (myDoneToday
              ? '<div class="inline-alert alert-success">تم تسجيل تأكيدك اليومي لهذا اليوم بنجاح.</div>'
              : '<form id="daily-form" class="form-grid">' +
                  '<div class="field"><label for="dd-type">نوع التصريح</label><select id="dd-type"><option value="presence">تأكيد حضور ونشاط اليوم</option><option value="no_movement">تصريح عدم وجود حركة اليوم</option></select></div>' +
                  '<div class="field"><label for="dd-notes">ملاحظات</label><input id="dd-notes" placeholder="أي ملاحظة تشغيلية"/></div>' +
                  '<div class="span-2"><button type="submit" class="btn btn-primary">تثبيت التسجيل اليومي</button></div>' +
                '</form>') +
          '</div></div>'
        : '') +
      '<div class="panel"><div class="panel-header"><h2 class="panel-title">التزام نقاط البيع اليوم (' + esc(today) + ')</h2></div>' +
        '<div class="table-wrap"><table class="data-table"><thead><tr><th>نقطة البيع</th><th>التاريخ</th><th>الحالة</th><th>ملاحظات</th></tr></thead><tbody>' + complianceRows + '</tbody></table></div>' +
      '</div>' +
      '<div class="panel"><div class="panel-header"><h2 class="panel-title">السجل التاريخي للتصريحات</h2></div>' +
        (list.length
          ? '<div class="table-wrap"><table class="data-table"><thead><tr><th>التاريخ</th><th>نقطة البيع</th><th>النوع</th><th>ملاحظات</th></tr></thead><tbody>' +
            list.map(function (d) {
              return '<tr><td class="mono">' + esc(d.declaration_date) + '</td><td>' + esc(getPosName(d.pos_id)) + '</td><td>' + (d.declaration_type === 'presence' ? 'تأكيد حضور' : 'تصريح عدم حركة') + '</td><td>' + esc(d.notes || '—') + '</td></tr>';
            }).join('') +
            '</tbody></table></div>'
          : '<div class="empty-state"><div class="empty-state-title">لا توجد تصريحات سابقة</div></div>') +
      '</div>';

    const form = document.getElementById('daily-form');
    if (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        const rec = {
          id: uuid(),
          fiscal_year_id: state.activeYearId,
          pos_id: state.user.pos_id,
          declaration_date: today,
          declaration_type: document.getElementById('dd-type').value,
          notes: document.getElementById('dd-notes').value.trim(),
          created_by: state.user.id,
          created_at: new Date().toISOString(),
        };
        state.data.daily_declarations.unshift(rec);
        addAudit('daily_declaration', 'daily_declaration', rec.id, rec.pos_id, rec.declaration_type, { date: today });
        commitOp({ kind: 'daily_declaration', data: rec });
        toast('تم تسجيل التصريح اليومي بنجاح.', 'success');
        renderDaily(host);
        renderSidebarAndTopbar();
      });
    }
  }

  /* ========================================================================
     5. الإشعارات (خضراء / حمراء للتحويلات والتنبيهات)
     ======================================================================== */
  function renderNotifications(host) {
    const notifs = getVisibleNotifications();
    const listHtml = notifs.map(function (n) {
      const trf = n.movement_id ? state.data.movements.find(function (m) { return m.id === n.movement_id; }) : null;
      const canReceive = trf && trf.movement_type === 'transfer_out' && trf.status === 'pending_transfer' &&
        (state.user.role === 'admin' || (state.user.role === 'pos_manager' && trf.target_pos_id === state.user.pos_id));

      return (
        '<div class="notif-row tone-' + esc(n.tone || 'neutral') + '">' +
          '<div>' +
            '<div class="notif-title">' + esc(n.title) + '</div>' +
            '<div class="notif-body">' + esc(n.body) + '</div>' +
            '<div class="notif-meta">' + esc(fmtDateTime(n.created_at)) + (n.pos_id ? ' · ' + esc(getPosName(n.pos_id)) : '') + (n.is_read ? ' · مقروء' : ' · جديد') + '</div>' +
          '</div>' +
          '<div class="cell-actions">' +
            (canReceive ? '<button type="button" class="btn btn-success btn-sm" data-n-recv="' + esc(trf.id) + '">تأكيد الاستلام</button>' : '') +
            (!n.is_read ? '<button type="button" class="btn btn-secondary btn-sm" data-n-read="' + esc(n.id) + '">تحديد كمقروء</button>' : '') +
          '</div>' +
        '</div>'
      );
    }).join('');

    host.innerHTML =
      '<div class="panel">' +
        '<div class="panel-header"><h2 class="panel-title">مركز الإشعارات الخضراء والحمراء</h2>' +
          (notifs.some(function (n) { return !n.is_read; })
            ? '<button type="button" class="btn btn-secondary btn-sm" id="mark-all-read-btn">تحديد الكل كمقروء</button>'
            : '') +
        '</div>' +
        (listHtml
          ? '<div class="notif-list">' + listHtml + '</div>'
          : '<div class="empty-state"><div class="empty-state-title">لا توجد إشعارات حالياً</div><div class="empty-state-sub">ستظهر التنبيهات الحمراء للتحويلات المعلقة والخضراء بعد تأكيد الاستلام.</div></div>') +
      '</div>';

    host.querySelectorAll('[data-n-read]').forEach(function (b) {
      b.addEventListener('click', function () {
        const id = b.getAttribute('data-n-read');
        const n = state.data.notifications.find(function (x) { return x.id === id; });
        if (n) {
          n.is_read = true;
          persistState();
          if (state.authMode === 'supabase' && isOnline()) {
            state.sb.from('notifications').update({ is_read: true }).eq('id', id).then(function () {});
          }
          render();
        }
      });
    });
    host.querySelectorAll('[data-n-recv]').forEach(function (b) {
      b.addEventListener('click', function () { confirmTransferReceipt(b.getAttribute('data-n-recv')); });
    });
    const allBtn = document.getElementById('mark-all-read-btn');
    if (allBtn) {
      allBtn.addEventListener('click', function () {
        notifs.forEach(function (n) { n.is_read = true; });
        persistState();
        render();
      });
    }
  }

  /* ========================================================================
     6. منشئ التقارير المخصص وتصدير PDF / CSV
     ======================================================================== */
  function renderReports(host) {
    const visible = filterVisibleMovements(state.data.movements, state.user, state.activeYearId);
    const stats = computeDashboardStats(visible, state.data.products, state.dashFilters);
    const colDefs = [
      { id: 'doc_number', label: 'رقم المستند' },
      { id: 'date', label: 'التاريخ' },
      { id: 'type', label: 'النوع' },
      { id: 'pos', label: 'نقطة البيع' },
      { id: 'party', label: 'الطرف' },
      { id: 'net', label: 'الصافي' },
      { id: 'vat', label: 'الضريبة' },
      { id: 'gross', label: 'الإجمالي' },
      { id: 'costs', label: 'شحن وتفريغ' },
      { id: 'margin', label: 'الهامش' },
      { id: 'status', label: 'الحالة' },
    ];
    const activeCols = colDefs.filter(function (c) {
      return state.reportConfig.columns.indexOf(c.id) !== -1;
    });

    function buildTableRowsHtml() {
      return stats.matched.map(function (m) {
        const party = m.movement_type === 'sale' ? m.customer_name : (m.target_pos_id ? getPosName(m.target_pos_id) : m.source_party);
        const cellMap = {
          doc_number: '<td class="mono">' + esc(m.doc_number) + '</td>',
          date: '<td>' + esc(fmtDate(m.movement_at)) + '</td>',
          type: '<td>' + esc(typeLabel(m.movement_type)) + '</td>',
          pos: '<td>' + esc(getPosName(m.pos_id)) + '</td>',
          party: '<td>' + esc(party || '—') + '</td>',
          net: '<td class="num">' + fmtMoney(m.net_total) + '</td>',
          vat: '<td class="num">' + fmtMoney(m.vat_total) + '</td>',
          gross: '<td class="num">' + fmtMoney(m.gross_total) + '</td>',
          costs: '<td class="num">' + fmtMoney((Number(m.shipping_cost) || 0) + (Number(m.unloading_total) || 0)) + '</td>',
          margin: '<td class="num">' + fmtMoney(m.margin_total) + '</td>',
          status: '<td>' + esc(statusLabel(m.status)) + '</td>',
        };
        return '<tr>' + activeCols.map(function (c) { return cellMap[c.id]; }).join('') + '</tr>';
      }).join('');
    }

    host.innerHTML =
      '<div class="panel"><div class="panel-header"><h2 class="panel-title">إعداد التقرير المخصص</h2>' +
        '<div class="head-actions">' +
          '<button type="button" id="rep-csv-btn" class="btn btn-secondary btn-sm">تنزيل CSV</button>' +
          '<button type="button" id="rep-pdf-btn" class="btn btn-primary btn-sm">تصدير / طباعة PDF</button>' +
        '</div></div>' +
        '<div class="panel-body">' +
          '<div class="field-hint">اختر الأعمدة المطلوب عرضها في التقرير والنسخة المطبوعة (PDF):</div>' +
          '<div class="cols-grid">' +
            colDefs.map(function (c) {
              const checked = state.reportConfig.columns.indexOf(c.id) !== -1 ? ' checked' : '';
              return '<label class="checkbox-row"><input type="checkbox" data-rep-col="' + esc(c.id) + '"' + checked + '/> ' + esc(c.label) + '</label>';
            }).join('') +
          '</div>' +
          '<div class="totals-strip" style="justify-content:flex-start;border:1px solid var(--border);border-radius:var(--radius-sm);margin-top:8px">' +
            '<div class="totals-item"><span>عدد الحركات:</span><strong>' + stats.count + '</strong></div>' +
            '<div class="totals-item"><span>صافي المبيعات:</span><strong>' + fmtMoney(stats.net_turnover) + '</strong></div>' +
            '<div class="totals-item"><span>الضريبة:</span><strong>' + fmtMoney(stats.vat_total) + '</strong></div>' +
            '<div class="totals-item"><span>الشحن والتفريغ:</span><strong>' + fmtMoney(stats.shipping_cost + stats.unloading_cost) + '</strong></div>' +
            '<div class="totals-item"><span>الهامش:</span><strong>' + fmtMoney(stats.margin_total) + '</strong></div>' +
          '</div>' +
        '</div></div>' +
      '<div class="panel"><div class="panel-header"><h2 class="panel-title">معاينة التقرير</h2><span class="panel-meta">السنة المالية ' + esc(getActiveYear() ? getActiveYear().year_label : '') + '</span></div>' +
        (stats.matched.length
          ? '<div class="table-wrap"><table class="data-table"><thead><tr>' + activeCols.map(function (c) { return '<th>' + esc(c.label) + '</th>'; }).join('') + '</tr></thead><tbody>' + buildTableRowsHtml() + '</tbody></table></div>'
          : '<div class="empty-state"><div class="empty-state-title">لا توجد بيانات مطابقة لبناء التقرير</div></div>') +
      '</div>';

    host.querySelectorAll('[data-rep-col]').forEach(function (cb) {
      cb.addEventListener('change', function () {
        const col = cb.getAttribute('data-rep-col');
        const idx = state.reportConfig.columns.indexOf(col);
        if (cb.checked && idx === -1) state.reportConfig.columns.push(col);
        else if (!cb.checked && idx !== -1 && state.reportConfig.columns.length > 1) state.reportConfig.columns.splice(idx, 1);
        renderReports(host);
      });
    });

    document.getElementById('rep-csv-btn').addEventListener('click', function () {
      const header = activeCols.map(function (c) { return '"' + c.label + '"'; }).join(',');
      const lines = stats.matched.map(function (m) {
        const party = m.movement_type === 'sale' ? m.customer_name : (m.target_pos_id ? getPosName(m.target_pos_id) : m.source_party);
        const vals = {
          doc_number: m.doc_number,
          date: fmtDate(m.movement_at),
          type: typeLabel(m.movement_type),
          pos: getPosName(m.pos_id),
          party: party || '',
          net: m.net_total,
          vat: m.vat_total,
          gross: m.gross_total,
          costs: (Number(m.shipping_cost) || 0) + (Number(m.unloading_total) || 0),
          margin: m.margin_total,
          status: statusLabel(m.status),
        };
        return activeCols.map(function (c) {
          return '"' + String(vals[c.id] === undefined ? '' : vals[c.id]).replace(/"/g, '""') + '"';
        }).join(',');
      });
      downloadBlob('\uFEFF' + [header].concat(lines).join('\n'), 'makhzoon-report-' + fmtDate(new Date().toISOString()) + '.csv', 'text/csv;charset=utf-8;');
      toast('تم تنزيل ملف التقرير CSV بنجاح.', 'success');
    });

    document.getElementById('rep-pdf-btn').addEventListener('click', function () {
      const fy = getActiveYear();
      const printArea = document.getElementById('print-area');
      printArea.innerHTML =
        '<div class="print-header">' +
          '<div><div class="print-title">تقرير حركة البضائع والمبيعات — نظام مخزون</div><div class="print-meta">السنة المالية: ' + esc(fy ? fy.year_label : '') + ' · أُعد بواسطة: ' + esc(state.user.full_name) + '</div></div>' +
          '<div class="print-meta">تاريخ الإصدار: ' + esc(fmtDateTime(new Date().toISOString())) + '</div>' +
        '</div>' +
        '<div style="display:flex;gap:18px;font-size:12px;margin-bottom:10px">' +
          '<span><strong>صافي المبيعات:</strong> ' + fmtMoney(stats.net_turnover) + '</span>' +
          '<span><strong>الضريبة:</strong> ' + fmtMoney(stats.vat_total) + '</span>' +
          '<span><strong>الشحن والتفريغ:</strong> ' + fmtMoney(stats.shipping_cost + stats.unloading_cost) + '</span>' +
          '<span><strong>الهامش:</strong> ' + fmtMoney(stats.margin_total) + '</span>' +
        '</div>' +
        '<table class="print-table"><thead><tr>' + activeCols.map(function (c) { return '<th>' + esc(c.label) + '</th>'; }).join('') + '</tr></thead><tbody>' + buildTableRowsHtml() + '</tbody></table>' +
        '<div class="print-footer"><span>تقرير معتمد من البيانات المؤكدة فقط</span><span>مخزون — إدارة المخزون ونقاط البيع</span></div>';
      window.print();
    });
  }

  /* ========================================================================
     7. الرسائل الخاصة واللوحة العامة
     ======================================================================== */
  function renderMessages(host) {
    const canPrivate = state.user.role === 'admin' || state.user.role === 'pos_manager';

    host.innerHTML =
      '<div class="section-head">' +
        '<div class="seg-tabs">' +
          '<button type="button" class="seg-tab' + (state.messagesTab === 'board' ? ' active' : '') + '" data-msg-tab="board">اللوحة العامة</button>' +
          (canPrivate ? '<button type="button" class="seg-tab' + (state.messagesTab === 'private' ? ' active' : '') + '" data-msg-tab="private">الرسائل الخاصة (إدارة ↔ نقاط البيع)</button>' : '') +
        '</div>' +
      '</div>' +
      '<div id="messages-sub-view"></div>';

    host.querySelectorAll('[data-msg-tab]').forEach(function (b) {
      b.addEventListener('click', function () {
        state.messagesTab = b.getAttribute('data-msg-tab');
        renderMessages(host);
      });
    });

    const sub = document.getElementById('messages-sub-view');
    if (state.messagesTab === 'board' || !canPrivate) {
      const anns = state.data.announcements || [];
      sub.innerHTML =
        (state.user.role === 'admin'
          ? '<div class="panel" style="margin-bottom:16px"><div class="panel-header"><h2 class="panel-title">نشر إعلان في اللوحة العامة</h2></div><div class="panel-body">' +
              '<form id="ann-form" class="stack-form">' +
                '<div class="field"><label for="ann-title">عنوان الإعلان</label><input id="ann-title" required placeholder="مثال: موعد الجرد الشهري"/></div>' +
                '<div class="field"><label for="ann-body">نص الإعلان</label><textarea id="ann-body" required placeholder="تفاصيل التوجيهات لجميع نقاط البيع"></textarea></div>' +
                '<div class="form-actions" style="border-top:none;padding-top:0;justify-content:space-between">' +
                  '<label class="checkbox-row"><input type="checkbox" id="ann-pin"/> تثبيت أعلى اللوحة</label>' +
                  '<button type="submit" class="btn btn-primary btn-sm">نشر الإعلان</button>' +
                '</div>' +
              '</form></div></div>'
          : '') +
        '<div class="panel">' +
          (anns.length
            ? '<div class="notif-list">' + anns.map(function (a) {
                return (
                  '<div class="notif-row">' +
                    '<div><div class="notif-title">' + (a.is_pinned ? '[مثبت] ' : '') + esc(a.title) + '</div>' +
                    '<div class="notif-body">' + esc(a.body) + '</div>' +
                    '<div class="notif-meta">' + esc(fmtDateTime(a.created_at)) + '</div></div>' +
                    (state.user.role === 'admin' ? '<button type="button" class="link-btn danger" data-del-ann="' + esc(a.id) + '">حذف</button>' : '') +
                  '</div>'
                );
              }).join('') + '</div>'
            : '<div class="empty-state"><div class="empty-state-title">لا توجد إعلانات في اللوحة العامة</div></div>') +
        '</div>';

      const form = document.getElementById('ann-form');
      if (form) {
        form.addEventListener('submit', function (e) {
          e.preventDefault();
          const rec = {
            id: uuid(),
            title: document.getElementById('ann-title').value.trim(),
            body: document.getElementById('ann-body').value.trim(),
            is_pinned: document.getElementById('ann-pin').checked,
            created_by: state.user.id,
            created_at: new Date().toISOString(),
          };
          state.data.announcements.unshift(rec);
          commitOp({ kind: 'upsert_master', table: 'announcements', data: rec });
          toast('تم نشر الإعلان للجميع.', 'success');
          renderMessages(host);
        });
      }
      sub.querySelectorAll('[data-del-ann]').forEach(function (b) {
        b.addEventListener('click', function () {
          const id = b.getAttribute('data-del-ann');
          state.data.announcements = state.data.announcements.filter(function (x) { return x.id !== id; });
          commitOp({ kind: 'delete_master', table: 'announcements', id: id });
          renderMessages(host);
        });
      });
    } else {
      const threads = state.user.role === 'admin'
        ? state.data.pos_locations
        : state.data.pos_locations.filter(function (p) { return p.id === state.user.pos_id; });
      if (!state.activeChatPosId && threads[0]) state.activeChatPosId = threads[0].id;
      const msgs = (state.data.messages || []).filter(function (m) { return m.pos_id === state.activeChatPosId; });

      sub.innerHTML =
        '<div class="chat-layout">' +
          '<div class="chat-threads">' +
            threads.map(function (p) {
              const unread = (state.data.messages || []).filter(function (m) { return m.pos_id === p.id && !m.is_read && m.sender_id !== state.user.id; }).length;
              return (
                '<button type="button" class="chat-thread-btn' + (state.activeChatPosId === p.id ? ' active' : '') + '" data-chat-pos="' + esc(p.id) + '">' +
                  '<span class="chat-thread-name">' + esc(p.name) + (unread ? ' (' + unread + ')' : '') + '</span>' +
                  '<span class="chat-thread-meta">' + esc(p.city || p.code) + '</span>' +
                '</button>'
              );
            }).join('') +
          '</div>' +
          '<div class="chat-pane">' +
            '<div class="chat-messages">' +
              (msgs.length
                ? msgs.map(function (m) {
                    const mine = m.sender_id === state.user.id;
                    return (
                      '<div class="msg-bubble' + (mine ? ' mine' : '') + '">' +
                        '<div class="msg-text">' + esc(m.body) + '</div>' +
                        '<div class="msg-meta">' + esc(roleLabel(m.sender_role)) + ' · ' + esc(fmtDateTime(m.created_at)) + '</div>' +
                      '</div>'
                    );
                  }).join('')
                : '<div class="empty-state"><div class="empty-state-title">لا توجد رسائل بعد مع هذه النقطة</div></div>') +
            '</div>' +
            '<form id="chat-form" class="chat-composer">' +
              '<input id="chat-input" placeholder="اكتب رسالتك الخاصة..." required/>' +
              '<button type="submit" class="btn btn-primary btn-sm">إرسال</button>' +
            '</form>' +
          '</div>' +
        '</div>';

      sub.querySelectorAll('[data-chat-pos]').forEach(function (b) {
        b.addEventListener('click', function () {
          state.activeChatPosId = b.getAttribute('data-chat-pos');
          (state.data.messages || []).forEach(function (m) {
            if (m.pos_id === state.activeChatPosId && m.sender_id !== state.user.id) m.is_read = true;
          });
          persistState();
          renderMessages(host);
          renderSidebarAndTopbar();
        });
      });

      document.getElementById('chat-form').addEventListener('submit', function (e) {
        e.preventDefault();
        const body = document.getElementById('chat-input').value.trim();
        if (!body || !state.activeChatPosId) return;
        const msg = {
          id: uuid(),
          pos_id: state.activeChatPosId,
          sender_id: state.user.id,
          sender_role: state.user.role,
          body: body,
          is_read: false,
          created_at: new Date().toISOString(),
        };
        state.data.messages.push(msg);
        commitOp({ kind: 'send_message', data: msg });
        renderMessages(host);
      });
    }
  }

  /* ========================================================================
     8. البيانات الأساسية والإدارة (Admin Only)
     ======================================================================== */
  function renderMaster(host) {
    const tabs = [
      { id: 'pos', label: 'نقاط البيع' },
      { id: 'products', label: 'المنتجات والعائلات' },
      { id: 'customers', label: 'العملاء حسب النقطة' },
      { id: 'users', label: 'المستخدمين والصلاحيات' },
      { id: 'years', label: 'الملفات السنوية' },
    ];

    host.innerHTML =
      '<div class="section-head">' +
        '<div class="seg-tabs">' +
          tabs.map(function (t) {
            return '<button type="button" class="seg-tab' + (state.masterTab === t.id ? ' active' : '') + '" data-ms-tab="' + esc(t.id) + '">' + esc(t.label) + '</button>';
          }).join('') +
        '</div>' +
      '</div>' +
      '<div id="master-sub-view"></div>';

    host.querySelectorAll('[data-ms-tab]').forEach(function (b) {
      b.addEventListener('click', function () {
        state.masterTab = b.getAttribute('data-ms-tab');
        renderMaster(host);
      });
    });

    const sub = document.getElementById('master-sub-view');

    if (state.masterTab === 'pos') {
      sub.innerHTML =
        '<div class="panel"><div class="panel-header"><h2 class="panel-title">نقاط البيع والمستودعات</h2><button type="button" class="btn btn-primary btn-sm" id="add-pos-btn">إضافة نقطة بيع</button></div>' +
          '<div class="table-wrap"><table class="data-table"><thead><tr><th>الرمز</th><th>الاسم</th><th>المدينة</th><th>الهاتف</th><th class="num">السعة القصوى</th><th>إجراءات</th></tr></thead><tbody>' +
            state.data.pos_locations.map(function (p) {
              return '<tr><td class="mono">' + esc(p.code) + '</td><td><strong>' + esc(p.name) + '</strong></td><td>' + esc(p.city) + '</td><td class="mono">' + esc(p.phone || '—') + '</td><td class="num">' + fmtQty(p.max_capacity) + '</td><td><button type="button" class="link-btn" data-edit-pos="' + esc(p.id) + '">تعديل</button></td></tr>';
            }).join('') +
          '</tbody></table></div></div>';

      document.getElementById('add-pos-btn').addEventListener('click', function () { openPosModal(null); });
      sub.querySelectorAll('[data-edit-pos]').forEach(function (b) {
        b.addEventListener('click', function () { openPosModal(state.data.pos_locations.find(function (x) { return x.id === b.getAttribute('data-edit-pos'); })); });
      });
    } else if (state.masterTab === 'products') {
      sub.innerHTML =
        '<div class="panel"><div class="panel-header"><h2 class="panel-title">المنتجات وعائلاتها</h2><div class="head-actions"><button type="button" class="btn btn-secondary btn-sm" id="add-fam-btn">إضافة عائلة</button><button type="button" class="btn btn-primary btn-sm" id="add-prod-btn">إضافة منتج</button></div></div>' +
          '<div class="table-wrap"><table class="data-table"><thead><tr><th>الرمز</th><th>المنتج</th><th>العائلة</th><th class="num">شراء</th><th class="num">بيع</th><th class="num">ضريبة%</th><th class="num">أدنى/أقصى</th><th>صلاحية</th><th>إجراءات</th></tr></thead><tbody>' +
            state.data.products.map(function (p) {
              return '<tr><td class="mono">' + esc(p.sku) + '</td><td><strong>' + esc(p.name) + '</strong></td><td>' + esc(getFamilyName(p.family_id)) + '</td><td class="num">' + fmtMoney(p.buy_price) + '</td><td class="num">' + fmtMoney(p.sale_price) + '</td><td class="num">' + p.vat_rate + '%</td><td class="num">' + p.min_stock + ' / ' + p.max_stock + '</td><td>' + (p.tracks_expiry ? 'نعم' : 'لا') + '</td><td><button type="button" class="link-btn" data-edit-prod="' + esc(p.id) + '">تعديل</button></td></tr>';
            }).join('') +
          '</tbody></table></div></div>';

      document.getElementById('add-fam-btn').addEventListener('click', openFamilyModal);
      document.getElementById('add-prod-btn').addEventListener('click', function () { openProductModal(null); });
      sub.querySelectorAll('[data-edit-prod]').forEach(function (b) {
        b.addEventListener('click', function () { openProductModal(state.data.products.find(function (x) { return x.id === b.getAttribute('data-edit-prod'); })); });
      });
    } else if (state.masterTab === 'customers') {
      sub.innerHTML =
        '<div class="panel"><div class="panel-header"><h2 class="panel-title">العملاء (تسجيل وإدارة حصرية للإدارة المركزية)</h2><button type="button" class="btn btn-primary btn-sm" id="add-cust-btn">إضافة عميل</button></div>' +
          '<div class="table-wrap"><table class="data-table"><thead><tr><th>اسم العميل</th><th>نقطة البيع</th><th>الرقم الضريبي</th><th>الهاتف</th><th>إجراءات</th></tr></thead><tbody>' +
            state.data.customers.map(function (c) {
              return '<tr><td><strong>' + esc(c.name) + '</strong></td><td>' + esc(getPosName(c.pos_id)) + '</td><td class="mono">' + esc(c.tax_number || '—') + '</td><td class="mono">' + esc(c.phone || '—') + '</td><td><button type="button" class="link-btn" data-edit-cust="' + esc(c.id) + '">تعديل</button></td></tr>';
            }).join('') +
          '</tbody></table></div></div>';

      document.getElementById('add-cust-btn').addEventListener('click', function () { openCustomerModal(null); });
      sub.querySelectorAll('[data-edit-cust]').forEach(function (b) {
        b.addEventListener('click', function () { openCustomerModal(state.data.customers.find(function (x) { return x.id === b.getAttribute('data-edit-cust'); })); });
      });
    } else if (state.masterTab === 'users') {
      sub.innerHTML =
        '<div class="inline-alert alert-neutral" style="margin-bottom:14px">لأسباب أمنية لا تستخدم الواجهة مفتاح <code>service_role</code>. أنشئ حساب الدخول الجديد في <strong>Supabase Auth → Users</strong> أولاً، ثم عدّل دوره ونقطة بيعه وصلاحياته من هنا.</div>' +
        '<div class="panel"><div class="panel-header"><h2 class="panel-title">المستخدمون والصلاحيات</h2></div>' +
          '<div class="table-wrap"><table class="data-table"><thead><tr><th>الاسم</th><th>البريد الإلكتروني</th><th>الدور</th><th>النقطة / الصلاحيات</th><th>الحالة</th><th>إجراءات</th></tr></thead><tbody>' +
            state.data.profiles.map(function (u) {
              const scope = u.role === 'admin'
                ? 'صلاحية كاملة'
                : u.role === 'pos_manager'
                  ? getPosName(u.pos_id)
                  : ((u.permitted_pos_ids || []).length + ' نقطة مصرح بها');
              return '<tr><td><strong>' + esc(u.full_name) + '</strong></td><td class="mono">' + esc(u.email) + '</td><td>' + esc(roleLabel(u.role)) + '</td><td>' + esc(scope) + '</td><td><span class="status-text ' + (u.is_active !== false ? 'status-confirmed' : 'status-pending') + '">' + (u.is_active !== false ? 'نشط' : 'موقوف') + '</span></td><td><button type="button" class="link-btn" data-edit-user="' + esc(u.id) + '">تعديل الصلاحية</button></td></tr>';
            }).join('') +
          '</tbody></table></div></div>';

      sub.querySelectorAll('[data-edit-user]').forEach(function (b) {
        b.addEventListener('click', function () { openUserModal(state.data.profiles.find(function (x) { return x.id === b.getAttribute('data-edit-user'); })); });
      });
    } else if (state.masterTab === 'years') {
      sub.innerHTML =
        '<div class="panel"><div class="panel-header"><h2 class="panel-title">الملفات السنوية المستقلة</h2><button type="button" class="btn btn-primary btn-sm" id="add-year-btn">فتح سنة مالية جديدة</button></div>' +
          '<div class="table-wrap"><table class="data-table"><thead><tr><th>السنة</th><th>من</th><th>إلى</th><th>الحالة</th><th>إجراءات</th></tr></thead><tbody>' +
            state.data.fiscal_years.map(function (fy) {
              return '<tr><td class="mono"><strong>' + esc(fy.year_label) + '</strong></td><td class="mono">' + esc(fy.start_date) + '</td><td class="mono">' + esc(fy.end_date) + '</td><td><span class="status-text ' + (fy.status === 'open' ? 'status-confirmed' : 'status-neutral') + '">' + (fy.status === 'open' ? 'مفتوحة' : 'مغلقة (أرشيف)') + '</span></td><td><button type="button" class="link-btn" data-toggle-fy="' + esc(fy.id) + '">' + (fy.status === 'open' ? 'إغلاق وأرشفة' : 'إعادة فتح') + '</button></td></tr>';
            }).join('') +
          '</tbody></table></div></div>';

      document.getElementById('add-year-btn').addEventListener('click', openNewYearModal);
      sub.querySelectorAll('[data-toggle-fy]').forEach(function (b) {
        b.addEventListener('click', function () {
          const fy = state.data.fiscal_years.find(function (x) { return x.id === b.getAttribute('data-toggle-fy'); });
          if (!fy) return;
          fy.status = fy.status === 'open' ? 'closed' : 'open';
          addAudit('update', 'fiscal_year', fy.id, null, fy.status, { year_label: fy.year_label });
          commitOp({ kind: 'upsert_master', table: 'fiscal_years', data: fy });
          toast('تم تحديث حالة السنة المالية ' + fy.year_label, 'success');
          render();
        });
      });
    }
  }

  function openPosModal(existing) {
    openModal(existing ? 'تعديل نقطة البيع' : 'إضافة نقطة بيع جديدة',
      '<form id="pos-form" class="stack-form">' +
        '<div class="form-grid">' +
          '<div class="field"><label>الرمز</label><input id="p-code" required value="' + esc(existing ? existing.code : '') + '" placeholder="RUH-04"/></div>' +
          '<div class="field"><label>الاسم</label><input id="p-name" required value="' + esc(existing ? existing.name : '') + '" placeholder="نقطة بيع المدينة"/></div>' +
          '<div class="field"><label>المدينة</label><input id="p-city" value="' + esc(existing ? existing.city : '') + '"/></div>' +
          '<div class="field"><label>الهاتف</label><input id="p-phone" value="' + esc(existing ? existing.phone : '') + '"/></div>' +
          '<div class="field"><label>السعة القصوى</label><input id="p-cap" type="number" value="' + esc(existing ? existing.max_capacity : 3000) + '"/></div>' +
          '<div class="field"><label>العنوان</label><input id="p-addr" value="' + esc(existing ? existing.address : '') + '"/></div>' +
        '</div>' +
        '<div class="form-actions"><button type="button" class="btn btn-secondary" data-close-modal>إلغاء</button><button type="submit" class="btn btn-primary">حفظ</button></div>' +
      '</form>'
    );
    document.getElementById('pos-form').addEventListener('submit', function (e) {
      e.preventDefault();
      const rec = {
        id: existing ? existing.id : uuid(),
        code: document.getElementById('p-code').value.trim(),
        name: document.getElementById('p-name').value.trim(),
        city: document.getElementById('p-city').value.trim(),
        phone: document.getElementById('p-phone').value.trim(),
        max_capacity: Number(document.getElementById('p-cap').value) || 3000,
        address: document.getElementById('p-addr').value.trim(),
        is_active: true,
      };
      if (existing) Object.assign(existing, rec); else state.data.pos_locations.push(rec);
      addAudit(existing ? 'update' : 'create', 'pos_location', rec.id, rec.id, '', { name: rec.name });
      commitOp({ kind: 'upsert_master', table: 'pos_locations', data: rec });
      closeModal(); toast('تم حفظ نقطة البيع.', 'success'); render();
    });
  }

  function openFamilyModal() {
    openModal('إضافة عائلة منتجات',
      '<form id="fam-form" class="stack-form">' +
        '<div class="field"><label>اسم العائلة</label><input id="f-name" required/></div>' +
        '<div class="field"><label>الوصف</label><input id="f-desc"/></div>' +
        '<div class="form-actions"><button type="button" class="btn btn-secondary" data-close-modal>إلغاء</button><button type="submit" class="btn btn-primary">حفظ</button></div>' +
      '</form>'
    );
    document.getElementById('fam-form').addEventListener('submit', function (e) {
      e.preventDefault();
      const rec = { id: uuid(), name: document.getElementById('f-name').value.trim(), description: document.getElementById('f-desc').value.trim() };
      state.data.product_families.push(rec);
      commitOp({ kind: 'upsert_master', table: 'product_families', data: rec });
      closeModal(); toast('تمت إضافة العائلة.', 'success'); render();
    });
  }

  function openProductModal(existing) {
    openModal(existing ? 'تعديل منتج' : 'إضافة منتج جديد',
      '<form id="prod-form" class="stack-form">' +
        '<div class="form-grid">' +
          '<div class="field"><label>رمز SKU</label><input id="pr-sku" required value="' + esc(existing ? existing.sku : '') + '"/></div>' +
          '<div class="field"><label>اسم المنتج</label><input id="pr-name" required value="' + esc(existing ? existing.name : '') + '"/></div>' +
          '<div class="field"><label>العائلة</label><select id="pr-fam">' +
            state.data.product_families.map(function (f) { return '<option value="' + esc(f.id) + '"' + (existing && existing.family_id === f.id ? ' selected' : '') + '>' + esc(f.name) + '</option>'; }).join('') +
          '</select></div>' +
          '<div class="field"><label>الوحدة</label><input id="pr-unit" value="' + esc(existing ? existing.unit : 'كرتون') + '"/></div>' +
          '<div class="field"><label>سعر الشراء</label><input id="pr-buy" type="number" step="0.01" value="' + esc(existing ? existing.buy_price : 0) + '"/></div>' +
          '<div class="field"><label>سعر البيع</label><input id="pr-sale" type="number" step="0.01" value="' + esc(existing ? existing.sale_price : 0) + '"/></div>' +
          '<div class="field"><label>الضريبة %</label><input id="pr-vat" type="number" step="0.1" value="' + esc(existing ? existing.vat_rate : 15) + '"/></div>' +
          '<div class="field"><label>أيام الركود</label><input id="pr-stag" type="number" value="' + esc(existing ? existing.stagnant_days : 30) + '"/></div>' +
          '<div class="field"><label>الحد الأدنى</label><input id="pr-min" type="number" value="' + esc(existing ? existing.min_stock : 10) + '"/></div>' +
          '<div class="field"><label>الحد الأقصى</label><input id="pr-max" type="number" value="' + esc(existing ? existing.max_stock : 300) + '"/></div>' +
          '<div class="field span-2"><label class="checkbox-row"><input id="pr-exp" type="checkbox"' + (existing && existing.tracks_expiry ? ' checked' : '') + '/> تتبع تاريخ الصلاحية</label></div>' +
        '</div>' +
        '<div class="form-actions"><button type="button" class="btn btn-secondary" data-close-modal>إلغاء</button><button type="submit" class="btn btn-primary">حفظ</button></div>' +
      '</form>'
    );
    document.getElementById('prod-form').addEventListener('submit', function (e) {
      e.preventDefault();
      const rec = {
        id: existing ? existing.id : uuid(),
        sku: document.getElementById('pr-sku').value.trim(),
        name: document.getElementById('pr-name').value.trim(),
        family_id: document.getElementById('pr-fam').value,
        unit: document.getElementById('pr-unit').value.trim() || 'قطعة',
        buy_price: Number(document.getElementById('pr-buy').value) || 0,
        sale_price: Number(document.getElementById('pr-sale').value) || 0,
        vat_rate: Number(document.getElementById('pr-vat').value) || 15,
        stagnant_days: Number(document.getElementById('pr-stag').value) || 30,
        min_stock: Number(document.getElementById('pr-min').value) || 10,
        max_stock: Number(document.getElementById('pr-max').value) || 300,
        tracks_expiry: document.getElementById('pr-exp').checked,
        is_active: true,
      };
      if (existing) Object.assign(existing, rec); else state.data.products.push(rec);
      addAudit(existing ? 'update' : 'create', 'product', rec.id, null, '', { sku: rec.sku });
      commitOp({ kind: 'upsert_master', table: 'products', data: rec });
      closeModal(); toast('تم حفظ المنتج.', 'success'); render();
    });
  }

  function openCustomerModal(existing) {
    openModal(existing ? 'تعديل العميل' : 'إضافة عميل جديد لنقطة بيع',
      '<form id="cust-form" class="stack-form">' +
        '<div class="form-grid">' +
          '<div class="field"><label>اسم العميل</label><input id="c-name" required value="' + esc(existing ? existing.name : '') + '"/></div>' +
          '<div class="field"><label>نقطة البيع</label><select id="c-pos">' +
            state.data.pos_locations.map(function (p) { return '<option value="' + esc(p.id) + '"' + (existing && existing.pos_id === p.id ? ' selected' : '') + '>' + esc(p.name) + '</option>'; }).join('') +
          '</select></div>' +
          '<div class="field"><label>الرقم الضريبي</label><input id="c-tax" class="mono" value="' + esc(existing ? existing.tax_number : '') + '"/></div>' +
          '<div class="field"><label>الهاتف</label><input id="c-phone" class="mono" value="' + esc(existing ? existing.phone : '') + '"/></div>' +
          '<div class="field span-2"><label>العنوان</label><input id="c-addr" value="' + esc(existing ? existing.address : '') + '"/></div>' +
        '</div>' +
        '<div class="form-actions"><button type="button" class="btn btn-secondary" data-close-modal>إلغاء</button><button type="submit" class="btn btn-primary">حفظ</button></div>' +
      '</form>'
    );
    document.getElementById('cust-form').addEventListener('submit', function (e) {
      e.preventDefault();
      const rec = {
        id: existing ? existing.id : uuid(),
        pos_id: document.getElementById('c-pos').value,
        name: document.getElementById('c-name').value.trim(),
        tax_number: document.getElementById('c-tax').value.trim(),
        phone: document.getElementById('c-phone').value.trim(),
        address: document.getElementById('c-addr').value.trim(),
        is_active: true,
      };
      if (existing) Object.assign(existing, rec); else state.data.customers.push(rec);
      addAudit(existing ? 'update' : 'create', 'customer', rec.id, rec.pos_id, '', { name: rec.name });
      commitOp({ kind: 'upsert_master', table: 'customers', data: rec });
      closeModal(); toast('تم حفظ العميل.', 'success'); render();
    });
  }

  function openUserModal(u) {
    if (!u) return;
    openModal('تعديل صلاحية المستخدم: ' + u.full_name,
      '<form id="usr-form" class="stack-form">' +
        '<div class="form-grid">' +
          '<div class="field"><label>الاسم</label><input id="u-name-inp" required value="' + esc(u.full_name) + '"/></div>' +
          '<div class="field"><label>الدور</label><select id="u-role">' +
            '<option value="admin"' + (u.role === 'admin' ? ' selected' : '') + '>مدير النظام</option>' +
            '<option value="pos_manager"' + (u.role === 'pos_manager' ? ' selected' : '') + '>مسؤول نقطة بيع</option>' +
            '<option value="visitor"' + (u.role === 'visitor' ? ' selected' : '') + '>زائر (قراءة فقط)</option>' +
          '</select></div>' +
          '<div class="field span-2"><label>نقطة البيع المسندة (لمسؤول النقطة)</label><select id="u-pos"><option value="">بدون</option>' +
            state.data.pos_locations.map(function (p) { return '<option value="' + esc(p.id) + '"' + (u.pos_id === p.id ? ' selected' : '') + '>' + esc(p.name) + '</option>'; }).join('') +
          '</select></div>' +
          '<div class="field span-2"><label>النقاط المسموح بقراءتها (للزائر)</label><div class="cols-grid">' +
            state.data.pos_locations.map(function (p) {
              const chk = (u.permitted_pos_ids || []).indexOf(p.id) !== -1 ? ' checked' : '';
              return '<label class="checkbox-row"><input type="checkbox" data-perm-pos="' + esc(p.id) + '"' + chk + '/> ' + esc(p.name) + '</label>';
            }).join('') +
          '</div></div>' +
          '<div class="field span-2"><label class="checkbox-row"><input type="checkbox" id="u-active"' + (u.is_active !== false ? ' checked' : '') + '/> الحساب نشط</label></div>' +
        '</div>' +
        '<div class="form-actions"><button type="button" class="btn btn-secondary" data-close-modal>إلغاء</button><button type="submit" class="btn btn-primary">حفظ الصلاحية</button></div>' +
      '</form>'
    );
    document.getElementById('usr-form').addEventListener('submit', function (e) {
      e.preventDefault();
      const permitted = [];
      document.querySelectorAll('[data-perm-pos]:checked').forEach(function (cb) {
        permitted.push(cb.getAttribute('data-perm-pos'));
      });
      u.full_name = document.getElementById('u-name-inp').value.trim();
      u.role = document.getElementById('u-role').value;
      u.pos_id = document.getElementById('u-pos').value || null;
      u.permitted_pos_ids = permitted;
      u.is_active = document.getElementById('u-active').checked;
      addAudit('update', 'profile', u.id, u.pos_id, 'تحديث صلاحية', { role: u.role });
      commitOp({ kind: 'upsert_master', table: 'profiles', data: u });
      closeModal(); toast('تم تحديث صلاحيات المستخدم.', 'success'); render();
    });
  }

  function openNewYearModal() {
    openModal('إنشاء ملف سنة مالية جديدة',
      '<form id="fy-form" class="stack-form">' +
        '<div class="form-grid">' +
          '<div class="field"><label>اسم السنة</label><input id="fy-label" class="mono" required placeholder="2027"/></div>' +
          '<div class="field"><label>الحالة</label><select id="fy-status"><option value="open">مفتوحة</option><option value="closed">مغلقة</option></select></div>' +
          '<div class="field"><label>تاريخ البداية</label><input id="fy-start" type="date" required value="2027-01-01"/></div>' +
          '<div class="field"><label>تاريخ النهاية</label><input id="fy-end" type="date" required value="2027-12-31"/></div>' +
        '</div>' +
        '<div class="form-actions"><button type="button" class="btn btn-secondary" data-close-modal>إلغاء</button><button type="submit" class="btn btn-primary">إنشاء</button></div>' +
      '</form>'
    );
    document.getElementById('fy-form').addEventListener('submit', function (e) {
      e.preventDefault();
      const rec = {
        id: uuid(),
        year_label: document.getElementById('fy-label').value.trim(),
        start_date: document.getElementById('fy-start').value,
        end_date: document.getElementById('fy-end').value,
        status: document.getElementById('fy-status').value,
        is_default: false,
      };
      state.data.fiscal_years.unshift(rec);
      addAudit('create', 'fiscal_year', rec.id, null, '', { year_label: rec.year_label });
      commitOp({ kind: 'upsert_master', table: 'fiscal_years', data: rec });
      closeModal(); toast('تم فتح ملف السنة المالية المستقل ' + rec.year_label, 'success'); render();
    });
  }

  /* ========================================================================
     9. سجل التدقيق والنسخ الاحتياطي وطابور المزامنة
     ======================================================================== */
  function renderAudit(host) {
    const logs = state.data.audit_logs || [];
    host.innerHTML =
      '<div class="two-col-grid">' +
        '<div class="panel"><div class="panel-header"><h2 class="panel-title">النسخ الاحتياطي والاستعادة</h2></div><div class="panel-body stack-form">' +
          '<p class="section-sub">صدّر نسخة JSON كاملة من كافة البيانات والسجلات أو استعدها عند الحاجة.</p>' +
          '<div class="head-actions">' +
            '<button type="button" id="backup-export-btn" class="btn btn-primary btn-sm">تصدير نسخة احتياطية JSON</button>' +
            '<label class="btn btn-secondary btn-sm" style="cursor:pointer">استعادة من ملف JSON<input type="file" id="backup-import-input" accept="application/json" hidden/></label>' +
          '</div>' +
        '</div></div>' +
        '<div class="panel"><div class="panel-header"><h2 class="panel-title">المزامنة المحلية والعمل دون اتصال</h2></div><div class="panel-body stack-form">' +
          '<p class="section-sub">العمليات في الطابور: <strong class="mono">' + state.queue.length + '</strong> · حالة الشبكة: <strong>' + (isOnline() ? 'متصل' : 'غير متصل') + '</strong></p>' +
          '<div class="head-actions">' +
            '<button type="button" id="toggle-offline-btn" class="btn btn-secondary btn-sm">' + (state.simulatedOffline ? 'إعادة الاتصال (إيقاف المحاكاة)' : 'محاكاة انقطاع الاتصال') + '</button>' +
            '<button type="button" id="force-sync-btn" class="btn btn-primary btn-sm">مزامنة الآن</button>' +
          '</div>' +
        '</div></div>' +
      '</div>' +
      '<div class="panel"><div class="panel-header"><h2 class="panel-title">سجل التدقيق الشامل (' + logs.length + ')</h2></div>' +
        (logs.length
          ? '<div class="table-wrap"><table class="data-table"><thead><tr><th>التاريخ والوقت</th><th>المستخدم</th><th>الدور</th><th>الإجراء</th><th>الكيان</th><th>السبب</th></tr></thead><tbody>' +
            logs.slice(0, 100).map(function (l) {
              return '<tr><td class="mono">' + esc(fmtDateTime(l.created_at)) + '</td><td>' + esc(l.actor_name || '—') + '</td><td>' + esc(roleLabel(l.actor_role)) + '</td><td><strong>' + esc(actionLabel(l.action)) + '</strong></td><td>' + esc(l.entity_type) + '</td><td>' + esc(l.reason || (l.payload && l.payload.doc_number) || '—') + '</td></tr>';
            }).join('') +
            '</tbody></table></div>'
          : '<div class="empty-state"><div class="empty-state-title">لا توجد سجلات تدقيق بعد</div></div>') +
      '</div>';

    document.getElementById('backup-export-btn').addEventListener('click', function () {
      addAudit('backup_export', 'system', 'backup', null, 'تصدير نسخة احتياطية JSON', {});
      downloadBlob(JSON.stringify({ exported_at: new Date().toISOString(), app: 'makhzoon', data: state.data }, null, 2), 'makhzoon-backup-' + fmtDate(new Date().toISOString()) + '.json', 'application/json');
      toast('تم تصدير النسخة الاحتياطية بنجاح.', 'success');
      renderAudit(host);
    });

    document.getElementById('backup-import-input').addEventListener('change', function (e) {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = function () {
        try {
          const parsed = JSON.parse(String(reader.result));
          if (!parsed.data || !Array.isArray(parsed.data.fiscal_years) || !Array.isArray(parsed.data.pos_locations)) {
            throw new Error('صيغة الملف غير صالحة');
          }
          state.data = parsed.data;
          state.activeYearId = state.data.fiscal_years[0].id;
          addAudit('backup_restore', 'system', 'backup', null, 'استعادة من ' + file.name, {});
          persistState();
          toast('تمت استعادة النسخة الاحتياطية بنجاح.', 'success');
          render();
        } catch (err) {
          toast('تعذرت استعادة النسخة: ' + err.message, 'error');
        }
      };
      reader.readAsText(file);
    });

    document.getElementById('toggle-offline-btn').addEventListener('click', function () {
      state.simulatedOffline = !state.simulatedOffline;
      updateSyncIndicator();
      if (!state.simulatedOffline) {
        processSyncQueue(false);
      } else {
        toast('تم تفعيل وضع عدم الاتصال: أي عملية جديدة ستُحفظ محلياً في الطابور.', 'warning');
      }
      renderAudit(host);
    });

    document.getElementById('force-sync-btn').addEventListener('click', function () {
      processSyncQueue(true);
    });
  }

  /* ---------- نافذة طابور المزامنة ---------- */
  function openSyncModal() {
    const qRows = state.queue.map(function (op, i) {
      return '<tr><td class="mono">' + (i + 1) + '</td><td>' + esc(op.kind) + '</td><td class="mono">' + esc(fmtDateTime(op.created_at)) + '</td></tr>';
    }).join('');
    openModal('حالة الاتصال والمزامنة',
      '<div class="stack-form">' +
        '<div class="inline-alert ' + (isOnline() ? 'alert-success' : 'alert-danger') + '">' +
          (isOnline() ? 'الاتصال متاح الآن.' : 'أنت تعمل دون اتصال — يتم حفظ العمليات محلياً وتتم مزامنتها تلقائياً عند عودة الشبكة.') +
        '</div>' +
        (qRows
          ? '<div class="table-wrap"><table class="data-table"><thead><tr><th>#</th><th>نوع العملية</th><th>الوقت</th></tr></thead><tbody>' + qRows + '</tbody></table></div>'
          : '<div class="empty-state"><div class="empty-state-title">لا توجد عمليات معلقة</div><div class="empty-state-sub">جميع البيانات متزامنة ومحدثة.</div></div>') +
        '<div class="form-actions">' +
          '<button type="button" class="btn btn-secondary" id="modal-toggle-offline">' + (state.simulatedOffline ? 'إعادة الاتصال' : 'محاكاة انقطاع الاتصال') + '</button>' +
          '<button type="button" class="btn btn-primary" id="modal-sync-now">مزامنة الآن</button>' +
        '</div>' +
      '</div>'
    );
    document.getElementById('modal-toggle-offline').addEventListener('click', function () {
      state.simulatedOffline = !state.simulatedOffline;
      updateSyncIndicator();
      if (!state.simulatedOffline) processSyncQueue(false);
      closeModal();
      toast(state.simulatedOffline ? 'تم تفعيل وضع عدم الاتصال.' : 'تمت إعادة الاتصال.', state.simulatedOffline ? 'warning' : 'success');
    });
    document.getElementById('modal-sync-now').addEventListener('click', function () {
      closeModal();
      processSyncQueue(true);
    });
  }

  /* ---------- أدوات مساعدة ---------- */
  function openModal(title, html) {
    const dlg = document.getElementById('app-modal');
    document.getElementById('modal-title').textContent = title;
    document.getElementById('modal-body').innerHTML = html;
    document.getElementById('modal-body').querySelectorAll('[data-close-modal]').forEach(function (b) {
      b.addEventListener('click', closeModal);
    });
    if (!dlg.open) dlg.showModal();
  }

  function closeModal() {
    const dlg = document.getElementById('app-modal');
    if (dlg && dlg.open) dlg.close();
  }

  function downloadBlob(content, filename, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function openSidebarMobile() {
    document.getElementById('sidebar').classList.add('open');
    document.getElementById('sidebar-backdrop').hidden = false;
  }

  function closeSidebarMobile() {
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('sidebar-backdrop').hidden = true;
  }

  /* ---------- الرسم الرئيسي ---------- */
  function render() {
    if (!state.user || !state.data) return;
    renderSidebarAndTopbar();
    const host = document.getElementById('content-area');
    host.innerHTML = '';

    const sectionRenderers = {
      dashboard: renderDashboard,
      movements: renderMovements,
      stock: renderStock,
      daily: renderDaily,
      notifications: renderNotifications,
      reports: renderReports,
      messages: renderMessages,
      master: renderMaster,
      audit: renderAudit,
    };

    const fn = sectionRenderers[state.activeSection] || renderDashboard;
    if ((state.activeSection === 'master' || state.activeSection === 'audit') && state.user.role !== 'admin') {
      state.activeSection = 'dashboard';
      renderDashboard(host);
      return;
    }
    fn(host);
  }

  /* ---------- تهيئة الأحداث عند التحميل ---------- */
  function boot() {
    initSupabaseClient();

    document.getElementById('login-form').addEventListener('submit', function (e) {
      e.preventDefault();
      handleSupabaseLogin(
        document.getElementById('login-email').value,
        document.getElementById('login-password').value
      );
    });

    document.querySelectorAll('.demo-login-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        enterDemoMode(btn.getAttribute('data-demo-role'));
      });
    });

    document.getElementById('logout-btn').addEventListener('click', logout);
    document.getElementById('menu-toggle-btn').addEventListener('click', openSidebarMobile);
    document.getElementById('sidebar-close-btn').addEventListener('click', closeSidebarMobile);
    document.getElementById('sidebar-backdrop').addEventListener('click', closeSidebarMobile);
    document.getElementById('modal-close-btn').addEventListener('click', closeModal);
    document.getElementById('sync-status-btn').addEventListener('click', openSyncModal);

    document.getElementById('fiscal-year-select').addEventListener('change', function (e) {
      state.activeYearId = e.target.value;
      saveJson(STORAGE_KEYS.ACTIVE_YEAR, state.activeYearId);
      render();
    });

    document.getElementById('primary-action-btn').addEventListener('click', function () {
      openMovementModal(null, state.user.role === 'admin' ? 'opening' : 'sale');
    });

    window.addEventListener('online', function () {
      updateSyncIndicator();
      processSyncQueue(false);
    });
    window.addEventListener('offline', function () {
      updateSyncIndicator();
      toast('انقطع الاتصال بالشبكة. سيتم حفظ العمليات محلياً حتى عودة الاتصال.', 'warning');
    });

    // استعادة جلسة Supabase تلقائياً إن وجدت
    if (state.sb) {
      state.sb.auth.getSession().then(async function (res) {
        if (res.data && res.data.session && res.data.session.user) {
          const profRes = await state.sb.from('profiles').select('*').eq('id', res.data.session.user.id).single();
          if (!profRes.error && profRes.data) {
            state.authMode = 'supabase';
            state.user = profRes.data;
            try {
              await fetchSupabaseData();
            } catch (_) {
              state.data = loadJson(STORAGE_KEYS.CACHE_STATE, {
                fiscal_years: [],
                pos_locations: [],
                product_families: [],
                products: [],
                customers: [],
                movements: [],
                daily_declarations: [],
                announcements: [],
                messages: [],
                notifications: [],
                profiles: [state.user],
                audit_logs: [],
              });
              state.activeYearId = state.data.fiscal_years[0] ? state.data.fiscal_years[0].id : null;
              toast('تم الدخول بوضع عدم الاتصال باستخدام النسخة المخزنة محلياً.', 'warning');
            }
            enterApp();
            processSyncQueue(false);
          }
        }
      }).catch(function () {});
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(typeof window !== 'undefined' ? window : globalThis);

/* ===== أصوات نقر وحركة ثلاثية الأبعاد — Vivid UI effects ===== */
(function () {
  var soundOn = true;
  var ctx = null;
  function click(freq, dur, gainVal) {
    if (!soundOn) return;
    try {
      ctx = ctx || new (window.AudioContext || window.webkitAudioContext)();
      if (ctx.state === 'suspended') ctx.resume();
      var o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'triangle'; o.frequency.value = freq || 660;
      g.gain.setValueAtTime(gainVal || 0.06, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + (dur || 0.09));
      o.connect(g); g.connect(ctx.destination);
      o.start(); o.stop(ctx.currentTime + (dur || 0.09));
    } catch (e) {}
  }
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('button, .nav-item, .seg-tab, a');
    if (!btn) return;
    click(btn.classList.contains('btn-primary') ? 880 : 620, 0.09, 0.055);
    if (btn.classList.contains('btn')) {
      var r = btn.getBoundingClientRect(), rip = document.createElement('span');
      rip.className = 'ripple';
      var size = Math.max(r.width, r.height);
      rip.style.width = rip.style.height = size + 'px';
      rip.style.left = (e.clientX - r.left - size / 2) + 'px';
      rip.style.top = (e.clientY - r.top - size / 2) + 'px';
      btn.appendChild(rip);
      setTimeout(function () { rip.remove(); }, 600);
    }
  }, true);
  document.addEventListener('change', function (e) {
    if (e.target.matches('select, input[type="checkbox"]')) click(520, 0.07, 0.04);
  }, true);
  // إمالة ثلاثية الأبعاد تتبع المؤشر على البطاقات
  document.addEventListener('mousemove', function (e) {
    var card = e.target.closest('.kpi-cell, .auth-card');
    if (!card) return;
    var r = card.getBoundingClientRect();
    var x = (e.clientX - r.left) / r.width - 0.5;
    var y = (e.clientY - r.top) / r.height - 0.5;
    card.style.transform = 'perspective(800px) rotateY(' + (x * 7) + 'deg) rotateX(' + (-y * 7) + 'deg) translateY(-4px)';
  });
  document.addEventListener('mouseout', function (e) {
    var card = e.target.closest && e.target.closest('.kpi-cell, .auth-card');
    if (card) card.style.transform = '';
  });
  // زر كتم الصوت
  function addToggle() {
    if (document.getElementById('sound-toggle')) return;
    var b = document.createElement('button');
    b.id = 'sound-toggle'; b.type = 'button'; b.textContent = '🔊';
    b.title = 'صوت النقر'; b.setAttribute('aria-label', 'تشغيل أو كتم صوت النقر');
    b.addEventListener('click', function () {
      soundOn = !soundOn;
      b.textContent = soundOn ? '🔊' : '🔇';
      if (soundOn) click(880, 0.1, 0.06);
    });
    document.body.appendChild(b);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addToggle);
  else addToggle();
})();

/* ===== تبويبات سفلية عائمة بأيقونات متحركة — Bottom bubble navigation ===== */
(function () {
  var ICONS = {
    dashboard: '📊', movements: '🚚', stock: '📦', daily: '✅',
    notifications: '🔔', reports: '📄', messages: '💬', master: '🗂️', audit: '🛡️'
  };
  var SHORT = {
    dashboard: 'الرئيسية', movements: 'الحركة', stock: 'المخزون', daily: 'الحضور',
    notifications: 'التنبيهات', reports: 'التقارير', messages: 'الرسائل', master: 'البيانات', audit: 'التدقيق'
  };
  var bar = null, bubble = null, lastKey = '';
  function build() {
    var shell = document.getElementById('app-shell');
    var sideBtns = document.querySelectorAll('#sidebar-nav [data-nav]');
    if (!shell || shell.hidden || !sideBtns.length) {
      if (bar) bar.style.display = 'none';
      return;
    }
    var items = [];
    sideBtns.forEach(function (b) {
      var badge = b.querySelector('.nav-count');
      items.push({
        id: b.getAttribute('data-nav'),
        active: b.classList.contains('active'),
        badge: badge ? badge.textContent.trim() : ''
      });
    });
    var key = items.map(function (i) { return i.id + (i.active ? '*' : '') + i.badge; }).join('|');
    if (!bar) {
      bar = document.createElement('nav');
      bar.id = 'bottom-nav';
      bar.setAttribute('aria-label', 'خدمات التطبيق');
      document.body.appendChild(bar);
    }
    bar.style.display = 'flex';
    if (key === lastKey && bar.children.length) { moveBubble(); return; }
    lastKey = key;
    bar.innerHTML = '<span class="bn-bubble"></span>' + items.map(function (i) {
      return '<button type="button" class="bn-item' + (i.active ? ' active' : '') + '" data-bn="' + i.id + '">' +
        '<span class="bn-icon">' + (ICONS[i.id] || '🍌') + '</span>' +
        '<span class="bn-label">' + (SHORT[i.id] || i.id) + '</span>' +
        (i.badge && i.badge !== '0' ? '<span class="bn-badge">' + i.badge + '</span>' : '') +
        '</button>';
    }).join('');
    bubble = bar.querySelector('.bn-bubble');
    bar.querySelectorAll('[data-bn]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var target = document.querySelector('#sidebar-nav [data-nav="' + btn.getAttribute('data-bn') + '"]');
        if (target) target.click();
        setTimeout(build, 60);
      });
    });
    requestAnimationFrame(moveBubble);
  }
  function moveBubble() {
    if (!bar || !bubble) return;
    var active = bar.querySelector('.bn-item.active');
    if (!active) { bubble.style.opacity = '0'; return; }
    bubble.style.opacity = '1';
    bubble.style.left = active.offsetLeft + 'px';
    bubble.style.width = active.offsetWidth + 'px';
  }
  var obs = new MutationObserver(function () { build(); });
  function start() {
    var nav = document.getElementById('sidebar-nav');
    var shell = document.getElementById('app-shell');
    if (nav) obs.observe(nav, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    if (shell) obs.observe(shell, { attributes: true, attributeFilter: ['hidden'] });
    window.addEventListener('resize', moveBubble);
    build();
    setInterval(build, 1500);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
