import { Rule, RuleType } from '@midwayjs/validate';

const MODULE_ENUM = [
  'interview',
  'knowledge',
  'firstclass',
  'soe',
  'civil',
  'project',
];

export class CreateAnnotationDTO {
  @Rule(RuleType.string().max(20).optional())
  userId?: string;

  @Rule(RuleType.string().max(100).required())
  articleKey: string;

  @Rule(
    RuleType.string()
      .valid(...MODULE_ENUM)
      .required()
  )
  module: string;

  @Rule(RuleType.string().valid('highlight', 'note').required())
  type: string;

  @Rule(RuleType.string().max(2000).required())
  selectedText: string;

  @Rule(RuleType.string().max(200).allow('').default(''))
  prefixText: string;

  @Rule(RuleType.string().max(200).allow('').default(''))
  suffixText: string;

  @Rule(RuleType.string().max(5000).optional().allow('', null))
  noteContent?: string;

  /** 仅自己可见 */
  @Rule(RuleType.boolean().optional())
  private?: boolean;

  /** 当前文章的站内路径，用来拼消息里的跳转地址 */
  @Rule(RuleType.string().max(200).optional().allow(''))
  path?: string;
}

export class AnnotationPrivateDTO {
  @Rule(RuleType.number().integer().required())
  id: number;

  @Rule(RuleType.boolean().required())
  private: boolean;
}

export class AnnotationLikeDTO {
  @Rule(RuleType.string().valid('note', 'reply').required())
  type: 'note' | 'reply';

  @Rule(RuleType.number().integer().required())
  id: number;

  @Rule(RuleType.string().max(200).optional().allow(''))
  path?: string;
}

export class AnnotationRepliesDTO {
  @Rule(RuleType.number().integer().required())
  annotationId: number;
}

export class AnnotationReplyDTO {
  @Rule(RuleType.number().integer().required())
  annotationId: number;

  @Rule(RuleType.string().max(1000).required())
  content: string;

  @Rule(RuleType.number().integer().optional().allow(null))
  replyToId?: number | null;

  @Rule(RuleType.string().max(200).optional().allow(''))
  path?: string;
}

export class AnnotationReplyDeleteDTO {
  @Rule(RuleType.number().integer().required())
  id: number;
}

export class AnnotationReportDTO {
  @Rule(RuleType.string().valid('note', 'reply').required())
  type: 'note' | 'reply';

  @Rule(RuleType.number().integer().required())
  id: number;

  @Rule(RuleType.string().max(200).optional().allow(''))
  reason?: string;
}

export class QueryAnnotationsDTO {
  @Rule(RuleType.string().max(100).required())
  articleKey: string;

  @Rule(
    RuleType.string()
      .valid(...MODULE_ENUM)
      .required()
  )
  module: string;
}

export class DeleteAnnotationDTO {
  @Rule(RuleType.number().integer().required())
  id: number;

  @Rule(RuleType.string().max(20).optional())
  userId?: string;
}
