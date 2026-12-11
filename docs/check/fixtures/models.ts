// Your Sequelize instance and its model of the reports table.
import { type CreationOptional, type InferAttributes, type InferCreationAttributes, Model, Sequelize } from 'sequelize';

export const sequelize = new Sequelize('postgres://app@localhost/app');

export class Report extends Model<InferAttributes<Report>, InferCreationAttributes<Report>> {
    declare id: string;
    declare status: CreationOptional<string | null>;
}
