import { Link } from 'react-router-dom';
import EmptyState from '../../components/ui/EmptyState.jsx';

export default function NotFoundPage() {
  return (
    <section className="madar-panel madar-section">
      <EmptyState
        icon="search"
        title="الصفحة غير موجودة (404)"
        description="الرابط الذي طلبته غير متاح أو تم نقله. يمكنك العودة إلى لوحة المتابعة الرئيسية."
        action={
          <Link className="madar-button madar-button-primary" to="/">
            العودة للوحة المتابعة
          </Link>
        }
      />
    </section>
  );
}
