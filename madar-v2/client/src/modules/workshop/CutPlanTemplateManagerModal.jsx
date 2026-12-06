import Button from '../../components/ui/Button.jsx';
import Modal from '../../components/ui/Modal.jsx';

export default function CutPlanTemplateManagerModal({
  open,
  onClose,
  busy,
  templateCode,
  templateMessage,
  managedTemplates,
  onApplyTemplate,
  onDuplicateTemplate,
  onDeactivateTemplate,
  onSaveCurrentAsTemplate,
  onSaveTemplateVersion,
}) {
  const canSaveNewVersion = templateCode !== 'manual'
    && managedTemplates.some((template) => template.code === templateCode && template.active);

  return (
    <Modal
      open={open}
      title="إدارة قوالب الشغل"
      description="كل تعديل يُحفظ كإصدار جديد؛ الإصدارات المستخدمة في عروض قديمة تظل محفوظة."
      onClose={onClose}
      wide
    >
      <div className="madar-stack">
        {templateMessage && <div className="madar-alert madar-alert-info" role="status">{templateMessage}</div>}
        {managedTemplates.length ? (
          <div className="madar-template-list">
            {managedTemplates.map((template) => (
              <article className="madar-template-card" key={template.code}>
                <div>
                  <strong>{template.label}</strong>
                  <small>{template.code} · إصدار {template.version} · {template.active ? 'نشط' : 'معطّل'}</small>
                  <small>{template.payload?.parts?.length ?? 0} بند محفوظ · {template.payload?.rotationAllowed ? 'اللف مفعّل في القالب' : 'بدون لف'}</small>
                </div>
                <div className="madar-inline-wrap">
                  {template.active && (
                    <Button size="small" variant="secondary" disabled={busy} onClick={() => onApplyTemplate(template.code)}>
                      تحميل للتعديل
                    </Button>
                  )}
                  <Button size="small" variant="ghost" disabled={busy} onClick={() => onDuplicateTemplate(template)}>
                    تكرار
                  </Button>
                  {template.active && (
                    <Button size="small" variant="ghost" disabled={busy} onClick={() => onDeactivateTemplate(template)}>
                      تعطيل
                    </Button>
                  )}
                </div>
              </article>
            ))}
          </div>
        ) : (
          <div className="madar-empty-state">لا توجد قوالب محفوظة بعد. استخدم «حفظ قالب من الإدخال الحالي» بعد تجهيز البنود.</div>
        )}
        <div className="madar-inline-wrap">
          <Button variant="secondary" disabled={busy} onClick={onSaveCurrentAsTemplate}>
            حفظ الإدخال الحالي كقالب جديد
          </Button>
          {canSaveNewVersion && (
            <Button variant="primary" disabled={busy} onClick={onSaveTemplateVersion}>
              حفظ التعديلات كإصدار جديد
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
