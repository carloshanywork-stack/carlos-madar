import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { formatDate, formatMoney, errorMessage } from '../../lib/format.js';
import Badge from '../../components/ui/Badge.jsx';
import Button from '../../components/ui/Button.jsx';
import EmptyState from '../../components/ui/EmptyState.jsx';
import Icon from '../../components/ui/Icon.jsx';
import PageHeader from '../../components/ui/PageHeader.jsx';
import Alert from '../../components/ui/Alert.jsx';
import LoadingState from '../../components/ui/LoadingState.jsx';
import '../workshop/workshop.css';

const maintenanceNames = {
  in_progress: 'قيد التنفيذ',
  review: 'مراجعة',
};
const machineNames = { cnc_router: 'CNC Router', laser: 'Laser', both: 'CNC + Laser', manual: 'يدوي' };

export default function OverviewPage({ canViewFinance = false }) {
  const [dashboard, setDashboard] = useState(null);
  const [profitability, setProfitability] = useState(null);
  const [tasks, setTasks] = useState([]);
  const [profitabilityError, setProfitabilityError] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Profitability Filters
  const [profStatusFilter, setProfStatusFilter] = useState('all');
  const [profHealthFilter, setProfHealthFilter] = useState('all');
  const [profSearch, setProfSearch] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    setProfitabilityError('');
    try {
      const [clients, maintenance, review, production, ready, materials] = await Promise.all([
        api.get('/api/clients'),
        api.get('/api/maintenance/orders?status=in_progress'),
        api.get('/api/maintenance/orders?status=review'),
        api.get('/api/workshop/orders?status=in_production'),
        api.get('/api/workshop/orders?status=ready'),
        api.get('/api/warehouse/materials'),
      ]);

      const recentMaintenance = [...maintenance, ...review]
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
        .slice(0, 5);

      const maintenanceDetails = await Promise.all(
        recentMaintenance.map(async (order) => {
          try {
            return await api.get(`/api/maintenance/orders/${order.id}`);
          } catch {
            return { ...order, cards: [] };
          }
        })
      );

      setDashboard({
        clients,
        maintenance,
        review,
        production,
        ready,
        materials,
        recentMaintenance: maintenanceDetails,
        recentWorkshop: [...production, ...ready]
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
          .slice(0, 5),
      });

      try {
        const taskQueue = await api.get('/api/operations/tasks');
        setTasks(taskQueue.tasks ?? []);
      } catch {
        setTasks([]);
      }
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }

    if (!canViewFinance) {
      setProfitability(null);
      return;
    }

    // Load finance-only workshop profitability summary.
    try {
      const profData = await api.get('/api/workshop/profitability');
      setProfitability(profData);
    } catch (caught) {
      // Graceful degradation if user lacks finance permissions (403) or offline
      if (caught?.status === 403 || caught?.status === 401) {
        setProfitability(null);
        setProfitabilityError('بيانات الربحية الإدارية تتطلب صلاحيات الإدارة المالية أو مدير النظام.');
      } else {
        setProfitabilityError(errorMessage(caught));
      }
    }
  }, [canViewFinance]);

  useEffect(() => {
    load();
  }, [load]);

  const lowStockCount = useMemo(
    () => dashboard?.materials?.filter((item) => item.is_low_stock).length ?? 0,
    [dashboard]
  );

  const kpis = dashboard
    ? [
        { label: 'العملاء النشطون', value: dashboard.clients.length, foot: 'ملفات العملاء المسجلة', icon: 'users', to: '/clients', tone: 'teal' },
        { label: 'الصيانة الميدانية', value: dashboard.maintenance.length + dashboard.review.length, foot: `${dashboard.review.length} بانتظار المراجعة`, icon: 'wrench', to: '/maintenance', tone: 'blue' },
        { label: 'تشغيل الورشة', value: dashboard.production.length, foot: `${dashboard.ready.length} جاهز للتسليم`, icon: 'factory', to: '/workshop', tone: 'gold' },
        { label: 'المخزون والمواد', value: lowStockCount, foot: 'مواد عند حد إعادة الطلب', icon: 'boxes', to: '/warehouse', tone: 'rose' },
      ]
    : [];

  // Filtered orders for profitability section
  const filteredProfOrders = useMemo(() => {
    if (!profitability?.orders) return [];
    return profitability.orders.filter((order) => {
      const matchSearch = `${order.orderCode} ${order.clientName || ''} ${order.productName || ''}`
        .toLowerCase()
        .includes(profSearch.toLowerCase());
      const matchStatus = profStatusFilter === 'all' || order.status === profStatusFilter;
      const margin = order.closeout?.enabled
        ? (order.closeout.actual.complete && Number(order.closeout.invoiceNetSalesCents) > 0
          ? Math.round(order.closeout.operatingResultCents / order.closeout.invoiceNetSalesCents * 1000) / 10 : null)
        : (order.marginPercent ?? null);
      let matchHealth = true;
      if (profHealthFilter !== 'all' && margin === null) matchHealth = false;
      else if (profHealthFilter === 'target') matchHealth = margin >= 20;
      else if (profHealthFilter === 'low') matchHealth = margin >= 0 && margin < 20;
      else if (profHealthFilter === 'loss') matchHealth = margin < 0;
      return matchSearch && matchStatus && matchHealth;
    });
  }, [profitability, profSearch, profStatusFilter, profHealthFilter]);

  // Aggregate metrics for filtered subset
  const filteredSummary = useMemo(() => {
    const list = filteredProfOrders.filter((order) => !order.closeout?.enabled);
    const revenue = list.reduce((s, o) => s + (Number(o.salePriceCents) || 0), 0);
    const sumKnownAmounts = (key) => {
      const amounts = list.map((order) => order[key]);
      if (amounts.some((amount) => amount === null || amount === undefined)) return null;
      const total = amounts.reduce((sum, amount) => sum + Number(amount), 0);
      return Number.isSafeInteger(total) ? total : null;
    };
    const cogs = sumKnownAmounts('totalCostCents');
    const mat = sumKnownAmounts('materialCostCents');
    const lab = sumKnownAmounts('laborCostCents');
    const mac = sumKnownAmounts('machineCostCents');
    const profit = cogs === null ? null : revenue - cogs;
    const margin = profit !== null && revenue > 0 ? Math.round((profit / revenue) * 1000) / 10 : null;
    const markup = profit !== null && cogs > 0 ? Math.round((profit / cogs) * 1000) / 10 : null;
    return { revenue, cogs, mat, lab, mac, profit, margin, markup, count: list.length };
  }, [filteredProfOrders]);

  return (
    <div className="madar-overview">
      <PageHeader
        kicker="مساحة العمل اليومية"
        title="مهام اليوم"
        description="ابدأ بما يحتاج إلى متابعتك، ثم راجع ملخص التشغيل من مكان واحد."
        actions={
          <button type="button" className="madar-button madar-button-secondary" onClick={load}>
            <Icon name="refresh" size={14} /> تحديث البيانات
          </button>
        }
      />

      {error && (
        <div className="madar-section">
          <Alert tone="error">{error}</Alert>
        </div>
      )}

      {loading && !dashboard ? (
        <LoadingState label="جارٍ تحميل لوحة المتابعة..." />
      ) : (
        <>
          <section className="madar-panel madar-section madar-overview-tasks">
            <div className="madar-panel-header"><div><h2>مهامي حسب الصلاحية</h2><p>قائمة قراءة من سجلات العمل المفتوحة في دورك الحالي.</p></div></div>
            {tasks.length ? (
              <div className="madar-table-wrap">
                <table className="madar-table">
                  <thead><tr><th>نوع المهمة</th><th>السجل</th><th>الحالة</th><th>فتح</th></tr></thead>
                  <tbody>
                    {tasks.slice(0, 15).map((task) => (
                      <tr key={task.id}>
                        <td data-label="نوع المهمة">{task.sourceLabel}</td>
                        <td className="madar-code" data-label="السجل">{task.title}</td>
                        <td data-label="الحالة">{task.status}</td>
                        <td data-label="فتح"><Link className="madar-table-link" to={task.href}>فتح السجل</Link></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <EmptyState icon="check" title="لا توجد مهام مفتوحة" description="تظهر هنا المهام التي تنتظر دورك." />}
          </section>

          <div className="madar-grid madar-grid-4 madar-overview-metrics">
            {kpis.map((item) => (
              <Link to={item.to} className="madar-kpi-link" key={item.label}>
                <article className={`madar-panel madar-kpi madar-kpi-${item.tone}`}>
                  <div className="madar-kpi-top">
                    <span className="madar-kpi-label">{item.label}</span>
                    <span className="madar-kpi-icon"><Icon name={item.icon} /></span>
                  </div>
                  <div className="madar-kpi-value">{item.value}</div>
                  <div className="madar-kpi-foot"><strong>{item.foot}</strong></div>
                </article>
              </Link>
            ))}
          </div>

          <nav className="madar-overview-shortcuts" aria-label="اختصارات مساحة العمل">
            <Link to="/clients"><Icon name="users" size={18} /><span>العملاء</span><Icon className="madar-overview-shortcut-arrow" name="chevron" size={15} /></Link>
            <Link to="/maintenance"><Icon name="wrench" size={18} /><span>الصيانة</span><Icon className="madar-overview-shortcut-arrow" name="chevron" size={15} /></Link>
            <Link to="/workshop"><Icon name="factory" size={18} /><span>الورشة</span><Icon className="madar-overview-shortcut-arrow" name="chevron" size={15} /></Link>
            <Link to="/warehouse"><Icon name="boxes" size={18} /><span>المخزون</span><Icon className="madar-overview-shortcut-arrow" name="chevron" size={15} /></Link>
          </nav>

          {/* Maintenance & Workshop Recent Feeds */}
          <div className="madar-grid madar-grid-2 madar-section madar-overview-recent">
            <section className="madar-panel">
              <div className="madar-panel-header">
                <div><h2>أحدث أعمال الصيانة الميدانية</h2><p>متابعة التشغيل دون بيانات مالية</p></div>
                <Link className="madar-button madar-button-ghost madar-button-small" to="/maintenance">عرض الكل <Icon name="chevron" size={13} /></Link>
              </div>
              {dashboard?.recentMaintenance.length ? (
                <div className="madar-table-wrap"><table className="madar-table">
                  <thead><tr><th>رقم الأمر</th><th>العميل</th><th>المنطقة</th><th>الآلات</th><th>الحالة</th></tr></thead>
                  <tbody>{dashboard.recentMaintenance.map((order) => {
                    const cards = order.cards ?? [];
                    const areas = [...new Set(cards.map((card) => card.machine_area).filter(Boolean))];
                    return (
                      <tr key={order.id}>
                        <td><Link className="madar-table-link madar-code" to={`/maintenance/${order.id}`}>{order.order_code}</Link></td>
                        <td>{order.client_name}</td>
                        <td>{areas.join('، ') || '—'}</td>
                        <td>{cards.length}</td>
                        <td><Badge status={order.status}>{maintenanceNames[order.status] ?? order.status}</Badge></td>
                      </tr>
                    );
                  })}</tbody>
                </table></div>
              ) : <EmptyState icon="wrench" title="لا توجد أعمال صيانة حديثة" description="ستظهر هنا الأوامر الجارية والمراجعة." />}
            </section>

            <section className="madar-panel">
              <div className="madar-panel-header">
                <div><h2>أحدث أوامر تشغيل الورشة</h2><p>الإنتاج الجاري والأوامر الجاهزة للتسليم</p></div>
                <Link className="madar-button madar-button-ghost madar-button-small" to="/workshop">عرض الكل <Icon name="chevron" size={13} /></Link>
              </div>
              {dashboard?.recentWorkshop.length ? (
                <div className="madar-table-wrap"><table className="madar-table">
                  <thead><tr><th>رقم الأمر</th><th>العميل</th><th>المنتج</th><th>الآلة</th><th>التسليم المتوقع</th><th>الحالة</th></tr></thead>
                  <tbody>{dashboard.recentWorkshop.map((order) => (
                    <tr key={order.id}>
                      <td><Link className="madar-table-link madar-code" to={`/workshop/${order.id}`}>{order.order_code}</Link></td>
                      <td>{order.client_name}</td><td>{order.product_name}</td>
                      <td>{machineNames[order.machine_type] ?? order.machine_type}</td>
                      <td>{formatDate(order.target_delivery_date)}</td>
                      <td><Badge status={order.status} /></td>
                    </tr>
                  ))}</tbody>
                </table></div>
              ) : <EmptyState icon="factory" title="الورشة هادئة حالياً" description="ابدأ أمراً جديداً لمتابعة مراحل الإنتاج هنا." />}
            </section>
          </div>

          {/* Management Dashboard Profitability Widget */}
          {canViewFinance && <section className="madar-panel madar-section">
            <div className="madar-panel-header">
              <div>
                <h2>مؤشرات ربحية الورشة وتكاليف الأوامر</h2>
                <p>متابعة صافي المبيعات، تكاليف الإنتاج الفعلية، مجمل الأرباح، ونسب الهامش والزيادة على التكلفة.</p>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <Link to="/workshop">
                  <Button size="small" variant="secondary" icon="factory">
                    أوامر الورشة
                  </Button>
                </Link>
              </div>
            </div>

            {profitability ? (
              <div className="madar-panel-body">
                {profitability.reportBasis && <p className="madar-table-muted madar-profitability-basis">{profitability.reportBasis}</p>}
                {/* 5 KPI Metric Cards */}
                <div className="madar-profitability-kpi-grid">
                  <div className="madar-profitability-kpi-card" style={{ '--card-accent': '#187b68' }}>
                    <div className="madar-profitability-kpi-label">إيراد سعر البيع المسجل · الأوامر القديمة</div>
                    <div className="madar-profitability-kpi-value madar-money">
                      {formatMoney(filteredSummary.revenue)}
                    </div>
                    <div className="madar-profitability-kpi-foot">أسعار السجل التقليدي؛ لا تشمل أوامر التقدير الحديثة</div>
                  </div>

                  <div className="madar-profitability-kpi-card" style={{ '--card-accent': '#e11d48' }}>
                    <div className="madar-profitability-kpi-label">تكلفة السجل التقليدي · شاملة الأجور</div>
                    <div className="madar-profitability-kpi-value madar-money" style={{ color: '#e11d48' }}>
                      {filteredSummary.cogs === null ? '—' : formatMoney(filteredSummary.cogs)}
                    </div>
                    <div className="madar-profitability-kpi-foot">
                      خامات: {filteredSummary.mat === null ? '—' : formatMoney(filteredSummary.mat)} · أجور: {filteredSummary.lab === null ? '—' : formatMoney(filteredSummary.lab)}
                    </div>
                  </div>

                  <div className="madar-profitability-kpi-card" style={{ '--card-accent': '#16a34a' }}>
                    <div className="madar-profitability-kpi-label">مجمل الأرباح</div>
                    <div className="madar-profitability-kpi-value madar-money" style={{ color: filteredSummary.profit === null ? undefined : filteredSummary.profit >= 0 ? '#16a34a' : '#ef4444' }}>
                      {filteredSummary.profit === null ? '—' : formatMoney(filteredSummary.profit)}
                    </div>
                    <div className="madar-profitability-kpi-foot">الفرق وفق أساس السجل التقليدي</div>
                  </div>

                  <div className="madar-profitability-kpi-card" style={{ '--card-accent': '#3b82f6' }}>
                    <div className="madar-profitability-kpi-label">الهامش وفق السجل التقليدي</div>
                    <div className="madar-profitability-kpi-value" style={{ color: filteredSummary.margin === null ? undefined : filteredSummary.margin >= 20 ? '#16a34a' : '#f59e0b' }}>
                      {filteredSummary.margin === null ? '—' : `${filteredSummary.margin}%`}
                    </div>
                    <div className="madar-profitability-kpi-foot">الربح ÷ المبيعات (المستهدف &gt;= 20%)</div>
                  </div>

                  <div className="madar-profitability-kpi-card" style={{ '--card-accent': '#8b5cf6' }}>
                    <div className="madar-profitability-kpi-label">العلامة على التكلفة · السجل التقليدي</div>
                    <div className="madar-profitability-kpi-value">
                      {filteredSummary.markup === null ? '—' : `${filteredSummary.markup}%`}
                    </div>
                    <div className="madar-profitability-kpi-foot">الربح ÷ التكلفة الفعلية</div>
                  </div>
                </div>

                {profitability.estimated && profitability.realized && <div className="madar-grid madar-grid-2" style={{ marginTop: 14, marginBottom: 18 }}>
                  <div className="madar-stat-tile"><span>التقدير المحفوظ · {profitability.estimated.orderCount} أمر</span><strong>{formatMoney(profitability.estimated.profitCents)} ربح متوقع</strong><small>مبيعات {formatMoney(profitability.estimated.netSalesCents)} · تكلفة {formatMoney(profitability.estimated.costCents)}</small></div>
                  <div className="madar-stat-tile"><span>الفعلي المفوتر · {profitability.realized.orderCount} أمر</span><strong>{formatMoney(profitability.realized.profitCents)} ربح فعلي</strong><small>مبيعات صافية {formatMoney(profitability.realized.netSalesCents)} · تكلفة {formatMoney(profitability.realized.costCents)}</small></div>
                </div>}

                {profitability.productionMetrics && <div className="madar-grid madar-grid-2 madar-production-metrics">
                  <div className="madar-stat-tile"><span>عينات عروض الورشة المعتمدة</span><strong>{profitability.productionMetrics.sampleCount}</strong><small>مستندات DEMO مستبعدة · المقارنة قبل أجور العامل</small></div>
                  <div className="madar-stat-tile"><span>متوسط إعداد العرض</span><strong>{profitability.productionMetrics.estimatePreparation.averageSeconds === null ? 'غير متاح' : `${(profitability.productionMetrics.estimatePreparation.averageSeconds / 60).toFixed(1)} دقيقة`}</strong><small>{profitability.productionMetrics.estimatePreparation.measuredSampleCount} مقاس · {profitability.productionMetrics.estimatePreparation.unavailableSampleCount} بلا وقت بدء</small></div>
                  <div className="madar-stat-tile"><span>فرق التقدير والفعلي المكتمل</span><strong>{profitability.productionMetrics.estimateVsActual.sampleCount ? formatMoney(profitability.productionMetrics.estimateVsActual.totalVarianceCents) : 'غير مكتمل'}</strong><small>{profitability.productionMetrics.estimateVsActual.sampleCount} مقارنة مكتملة · {profitability.productionMetrics.estimateVsActual.incompleteSampleCount} فعلي ناقص</small></div>
                  <div className="madar-stat-tile"><span>صافي وفر البواقي المثبت</span><strong>{profitability.productionMetrics.offcutSavings.sampleCount ? formatMoney(profitability.productionMetrics.offcutSavings.totalCents) : 'غير متاح'}</strong><small>{profitability.productionMetrics.offcutSavings.sampleCount} لقطة تستخدم باقيًا</small></div>
                  <div className="madar-stat-tile"><span>جاهزية الورشة في الموعد</span><strong>{profitability.productionMetrics.onTimeReadiness.percent === null ? 'غير متاح' : `${profitability.productionMetrics.onTimeReadiness.percent}%`}</strong><small>{profitability.productionMetrics.onTimeReadiness.onTimeCount} من {profitability.productionMetrics.onTimeReadiness.sampleCount} أمر جاهز بموعد مستند</small></div>
                </div>}

                {/* Filter Toolbar */}
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 14 }}>
                  <label className="madar-field madar-search" style={{ minWidth: 240, flex: 1 }}>
                    <Icon name="search" size={15} />
                    <input
                      value={profSearch}
                      onChange={(e) => setProfSearch(e.target.value)}
                      placeholder="ابحث برقم الأمر أو العميل أو المنتج..."
                      aria-label="بحث أوامر الربحية"
                    />
                  </label>

                  <select
                    className="madar-field"
                    style={{ padding: '6px 12px', borderRadius: 8, border: '1px solid var(--madar-border)' }}
                    value={profStatusFilter}
                    onChange={(e) => setProfStatusFilter(e.target.value)}
                    aria-label="تصفية حسب مرحلة الأمر"
                  >
                    <option value="all">كل مراحل التشغيل</option>
                    <option value="in_production">قيد التشغيل</option>
                    <option value="ready">جاهز للتسليم</option>
                    <option value="delivered_archived">تم التسليم ومؤرشف</option>
                  </select>

                  <select
                    className="madar-field"
                    style={{ padding: '6px 12px', borderRadius: 8, border: '1px solid var(--madar-border)' }}
                    value={profHealthFilter}
                    onChange={(e) => setProfHealthFilter(e.target.value)}
                    aria-label="تصفية حسب صحة الهامش"
                  >
                    <option value="all">كل الهوامش</option>
                    <option value="target">هوامش صحية ومطابقة (≥ 20%)</option>
                    <option value="low">هوامش منخفضة (&lt; 20%)</option>
                    <option value="loss">أوامر خاسرة (&lt; 0%)</option>
                  </select>
                </div>

                {/* Orders Costing Table */}
                {filteredProfOrders.length ? (
                  <div className="madar-table-wrap">
                    <table className="madar-table">
                      <thead>
                        <tr>
                          <th>أمر التشغيل</th>
                          <th>العميل</th>
                          <th>المنتج</th>
                          <th>الحالة</th>
                          <th>البيع الصافي / سعر البيع</th>
                          <th>التكلفة الفعلية</th>
                          <th>مجمل الربح</th>
                          <th>الهامش %</th>
                          <th>المارك آب %</th>
                          <th>انحراف المقايسة</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredProfOrders.map((ord) => {
                          const modern = ord.closeout?.enabled === true;
                          const margin = modern
                            ? (ord.closeout.actual.complete && Number(ord.closeout.invoiceNetSalesCents) > 0
                              ? Math.round(ord.closeout.operatingResultCents / ord.closeout.invoiceNetSalesCents * 1000) / 10 : null)
                            : (ord.marginPercent || 0);
                          return (
                            <tr key={ord.orderId}>
                              <td>
                                <Link className="madar-table-link madar-code" to={`/workshop/${ord.orderId}`}>
                                  {ord.orderCode}
                                </Link>
                              </td>
                              <td>{ord.clientName || '—'}</td>
                              <td>{ord.productName}</td>
                              <td><Badge status={ord.status} /></td>
                              <td className="madar-money">{modern ? <>{ord.closeout.invoiceNetSalesCents === null ? 'غير مفوتر' : formatMoney(ord.closeout.invoiceNetSalesCents)}<small className="madar-table-muted">مقترح {ord.closeout.estimate.suggestedNetPriceCents === null ? 'غير متاح' : formatMoney(ord.closeout.estimate.suggestedNetPriceCents)} · معتمد {ord.closeout.estimate.approvedQuoteNetCents === null ? 'غير متاح' : formatMoney(ord.closeout.estimate.approvedQuoteNetCents)}</small></> : formatMoney(ord.salePriceCents)}</td>
                              <td className="madar-money" style={{ color: '#e11d48' }}>{modern ? (ord.closeout.actual.complete ? formatMoney(ord.closeout.actual.totalCents) : 'غير مكتمل') : formatMoney(ord.totalCostCents)}</td>
                              <td className="madar-money" style={{ color: (modern ? ord.closeout.operatingResultCents : ord.grossProfitCents) >= 0 ? '#16a34a' : '#ef4444', fontWeight: 700 }}>
                                {modern ? (ord.closeout.operatingResultCents === null ? 'غير مكتمل' : formatMoney(ord.closeout.operatingResultCents)) : formatMoney(ord.grossProfitCents)}
                              </td>
                              <td>
                                <span style={{ color: margin === null ? 'var(--madar-muted)' : margin >= 20 ? '#16a34a' : margin >= 0 ? '#f59e0b' : '#ef4444', fontWeight: 700 }}>
                                  {margin === null ? '—' : `${margin}%`}
                                </span>
                              </td>
                              <td>{modern ? 'قبل الأجور' : `${ord.markupPercent || 0}%`}</td>
                              <td>
                                {modern ? (ord.closeout.estimateToActualVarianceCents === null
                                  ? <span className="madar-table-muted">فعلي غير مكتمل</span>
                                  : formatMoney(ord.closeout.estimateToActualVarianceCents)) : ord.variance ? (
                                  <span style={{ fontSize: '0.85rem', color: ord.variance.varianceCents > 0 ? '#ef4444' : '#16a34a' }}>
                                    {ord.variance.varianceCents > 0 ? `+${formatMoney(ord.variance.varianceCents)}` : 'مطابق للتقديري'}
                                  </span>
                                ) : (
                                  <span className="madar-table-muted">—</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <EmptyState
                    icon="chart"
                    title="لا توجد أوامر مطابقة لخيارات التصفية"
                    description="جرّب تعديل كلمات البحث أو تصفية مراحل التشغيل أو الهامش."
                  />
                )}
              </div>
            ) : profitabilityError ? (
              <div className="madar-panel-body">
                <Alert tone="info">
                  <Icon name="shield" size={16} /> {profitabilityError}
                </Alert>
              </div>
            ) : (
              <div className="madar-panel-body">
                <LoadingState label="جارٍ تحميل تحليل ربحية الورشة..." />
              </div>
            )}
          </section>}
        </>
      )}
    </div>
  );
}
