import { Link, Navigate, useParams } from "react-router";
import { Card, Crumb, PageHead } from "../ui/controls";
import { TOPICS } from "./guide/topics";

export function GuidePage() {
  return (
    <div className="wiz">
      <PageHead title="Panduan" text="Cara menggunakan panel ini, dari awal sampai pemulihan." />
      <Card>
        <ul className="list">
          {TOPICS.map(({ id, title, text }) => (
            <li key={id}>
              <div>
                <Link className="row-link" to={`/guide/${id}`}>
                  <strong>{title}</strong>
                </Link>
                <p className="dim">{text}</p>
              </div>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

export function GuideTopicPage() {
  const { topic: id } = useParams();
  const at = TOPICS.findIndex((topic) => topic.id === id);
  const topic = TOPICS[at];
  if (!topic) return <Navigate to="/guide" replace />;
  const previous = TOPICS[at - 1];
  const next = TOPICS[at + 1];
  return (
    <div className="wiz">
      <Crumb to="/guide" label="Panduan" current={topic.title} />
      <PageHead title={topic.title} text={topic.text} />
      <Card pad>
        <div className="guide-body">{topic.body}</div>
      </Card>
      <nav className="guide-next" aria-label="Topik lain">
        {previous ? (
          <Link className="btn" to={`/guide/${previous.id}`}>
            Sebelumnya: {previous.title}
          </Link>
        ) : (
          <span />
        )}
        {next && (
          <Link className="btn" to={`/guide/${next.id}`}>
            Berikutnya: {next.title}
          </Link>
        )}
      </nav>
    </div>
  );
}
