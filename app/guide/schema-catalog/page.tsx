import { TopicArticle } from '../TopicArticle';
import { guideArticleMetadata } from '../topics';

const topic = 'schema-catalog';

export const metadata = guideArticleMetadata(topic);

export default function Page() {
  return <TopicArticle topic={topic} />;
}
