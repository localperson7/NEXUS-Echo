import { Icon } from "./Icon";
import { COLLECTION_GROUP, ROUTES, routeTrail, type RouteDef } from "../lib/nav";

export function Breadcrumbs({ page }: { page: RouteDef }) {
  return (
    <nav className="breadcrumbs" aria-label="Путь к странице">
      <ol>
        {routeTrail(page).map(({ href, label }) => (
          <li key={href ?? page.id}>
            {href ? <a href={href}>{label}</a> : <span aria-current="page">{label}</span>}
          </li>
        ))}
      </ol>
    </nav>
  );
}

export function RouteCollection({ id }: { id: keyof typeof COLLECTION_GROUP }) {
  const pages = ROUTES.filter((page) => page.group === COLLECTION_GROUP[id]);
  return (
    <ul className="route-collection" aria-label={id === "studios" ? "Студии" : "Системные разделы"}>
      {pages.map((page) => (
        <li key={page.id}>
          <a href={`#/${page.id}`} className="glass">
            <Icon name={page.icon} size={19} />
            <span>{page.title}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}
