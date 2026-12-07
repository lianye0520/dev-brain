/**
 * 统一的 Markdown 渲染组件。
 * 结合 remark-gfm 支持表格、任务列表与代码块，统一应用于草稿卡片正文和 Wiki 词条阅读器。
 */
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

interface MarkdownViewProps {
  content: string;
  className?: string;
}

export function MarkdownView({ content, className = '' }: MarkdownViewProps) {
  return (
    <div className={`devbrain-prose ${className}`}>
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
    </div>
  );
}
