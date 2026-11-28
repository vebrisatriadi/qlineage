import { TopicArticle } from '../TopicArticle';
import { guideArticleMetadata } from '../topics';

const topic = 'workspace-privacy';

export const metadata = guideArticleMetadata(topic);

export default function Page() {
  return <TopicArticle topic={topic} />;
}
