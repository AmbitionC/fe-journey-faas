import { Entity, Column } from 'typeorm';
import { omit } from 'lodash';
import { BaseEntity } from './base';
import { OmitVO } from '../utils/vo.utils';

@Entity({ name: 'user' })
export class UserEntity extends BaseEntity {
  @Column({ comment: '手机号' })
  phoneNumber: string;

  @Column({ comment: '用户昵称' })
  nickName: string;

  @Column({ comment: '密码' })
  password: string;

  @Column({ comment: '头像' })
  avatar?: string;

  @Column({ comment: '是否为会员', default: false })
  isMember?: boolean;

  @Column({ comment: '会员到期时间', default: '' })
  memberDate?: string;

  @Column({ comment: '邀请码', default: '' })
  inviteCode?: string;

  @Column({ comment: '角色: user | admin', default: 'user' })
  role: string;

  @Column({ comment: '作品档案是否公开（PRD-03 F6，默认不公开，用户主动开启）', default: false })
  portfolioPublic?: boolean;

  @Column({ comment: '作品档案一句话简介', length: 255, nullable: true })
  portfolioHeadline?: string;

  @Column({ comment: '个人主页是否公开（/u/:slug，默认公开，可在设置里关掉）', default: true })
  profilePublic?: boolean;

  toVO(): UserVO {
    const userVO = omit<UserEntity>(this, ['password']) as UserVO;
    return userVO;
  }
}

export class UserVO extends OmitVO(UserEntity, ['password']) {
  avatarPath?: string;
}
